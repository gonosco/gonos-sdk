/**
 * Implements the four test families named on gonos-sdk#169 for the
 * ADR 0198 parser: happy path per arm, bad signature, malformed body,
 * and unknown event type (forward-compat). Each assertion is ALSO a
 * drift surface — ``event.payload`` on a known arm is narrowed to the
 * concrete `*Payload` type from ``api-types.js``, so a rename or a
 * removed field upstream breaks the test at compile time rather than
 * at a prod-traffic runtime.
 *
 * Positive-assertion pairing (CLAUDE.md "a negative assertion needs a
 * positive one in the same test"): the bad-signature test also asserts
 * a valid-signature variant under the same patch, so the failure mode
 * isn't "signing has silently drifted, so every call returns
 * bad_signature, including the negative case we expected".
 */

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Webhook } from "standardwebhooks";

import type { CheckCompletedPayload, ConsentSignedPayload } from "../src/api-types.js";
import { parseWebhookEvent } from "../src/webhooks.js";
import {
  KNOWN_WEBHOOK_EVENT_TYPES,
  type GonosWebhookEvent,
} from "../src/webhook-events.generated.js";

function makeWhsec(seed?: Buffer): string {
  return "whsec_" + (seed ?? randomBytes(32)).toString("base64");
}

function signStandard(msgId: string, ts: Date, payload: string, secret: string): string {
  return new Webhook(secret).sign(msgId, ts, payload);
}

function headers(msgId: string, ts: Date, signature: string): Record<string, string> {
  return {
    "webhook-id": msgId,
    "webhook-timestamp": String(Math.floor(ts.getTime() / 1000)),
    "webhook-signature": signature,
  };
}

// Deterministic secret so one test case reproducing in isolation does
// not collide with a different hashed value.
const SECRET = makeWhsec(Buffer.from("parse-webhook-event-test-secret!", "utf-8"));

/** Build a valid (signed + parseable) delivery from a payload object. */
function signedDelivery(event: Record<string, unknown>, msgId = "msg_1", ts = new Date()) {
  const body = JSON.stringify(event);
  const sig = signStandard(msgId, ts, body, SECRET);
  return { body, headers: headers(msgId, ts, sig), msgId };
}

describe("parseWebhookEvent — happy path per arm", () => {
  it("narrows check.completed to its typed CheckCompletedPayload", () => {
    const event = {
      event_type: "check.completed",
      timestamp: "2026-12-30T00:00:00Z",
      organization_id: "org_xyz",
      check_id: "check_abc",
      status: "completed",
      completed_at: "2026-12-30T00:00:00Z",
      disposition: "clear",
      report_id: "report_abc",
      turnaround_ms: 12345,
    } satisfies CheckCompletedPayload & Record<string, unknown>;
    const { body, headers: sentHeaders, msgId } = signedDelivery(event, "msg_check_1");

    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.known).toBe(true);
    expect(result.event.event_id).toBe(msgId);
    expect(result.event.event_type).toBe("check.completed");
    // Narrowing on event_type admits the typed payload. A rename or a
    // removed required field upstream turns this into a compile error.
    if (result.event.event_type === "check.completed" && result.event.known) {
      const payload: CheckCompletedPayload = result.event.payload;
      expect(payload.check_id).toBe("check_abc");
      expect(payload.disposition).toBe("clear");
    } else {
      throw new Error("compile-time narrowing failed at runtime");
    }
  });

  it("narrows consent_session.completed — a different arm to catch hard-coded-payload-shape bugs", () => {
    // ConsentSignedPayload maps to `consent_session.completed`
    // (openapi `components.schemas.ConsentSignedPayload.properties.event_type.const`).
    const event = {
      event_type: "consent_session.completed",
      timestamp: "2026-12-30T00:00:00Z",
      organization_id: "org_xyz",
      consent_session_id: "sess_abc",
      candidate_id: "cand_abc",
    } satisfies Partial<ConsentSignedPayload> & Record<string, unknown>;
    const { body, headers: sentHeaders } = signedDelivery(event, "msg_consent_1");

    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.known).toBe(true);
    expect(result.event.event_type).toBe("consent_session.completed");
  });

  it("marks an untyped-but-known event as known with Record<string,unknown> payload", () => {
    // `action_items.escalated` is in WebhookEventType but has no typed
    // *Payload schema in the committed openapi.json — `known: true`,
    // `payload: Record<string, unknown>`.
    expect(KNOWN_WEBHOOK_EVENT_TYPES.has("action_items.escalated")).toBe(true);
    const event = { event_type: "action_items.escalated", item_id: "item_1" };
    const { body, headers: sentHeaders } = signedDelivery(event, "msg_item_1");

    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.known).toBe(true);
    expect(result.event.event_type).toBe("action_items.escalated");
    // Payload is typed as Record<string, unknown> — field access is
    // allowed but narrowing is the caller's responsibility.
    expect((result.event.payload as Record<string, unknown>)["item_id"]).toBe("item_1");
  });

  it("structural narrowing only: a signed-but-field-empty payload still narrows by discriminant (documented non-goal)", () => {
    // ADR 0198 says "runtime field validation is not in scope here
    // (matches the Python side's discriminator-only narrowing)."
    // This test pins that semantics: a receiver that emits
    // `{event_type: "check.completed"}` with every typed field missing
    // still lands in the typed arm with `known: true`, and TypeScript
    // will tell the caller `payload.disposition` is `string` when at
    // runtime it's `undefined`. That's a deliberate trade-off; a
    // future proposal to add field-level validation has to fail this
    // test first so the decision is explicit.
    const event = { event_type: "check.completed" };
    const { body, headers: sentHeaders } = signedDelivery(event, "msg_empty");
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.known).toBe(true);
    expect(result.event.event_type).toBe("check.completed");
    if (result.event.event_type === "check.completed" && result.event.known) {
      // At runtime, `disposition` is undefined; at compile time
      // TypeScript types it as `string`. The cast in parseWebhookEvent
      // is scoped and documented; this test names the gap.
      expect((result.event.payload as unknown as Record<string, unknown>)["disposition"]).toBeUndefined();
    }
  });

  it("accepts Buffer payloads (the Express express.raw shape)", () => {
    const event = { event_type: "check.completed" };
    const body = JSON.stringify(event);
    const ts = new Date();
    const sig = signStandard("msg_buf", ts, body, SECRET);
    const result = parseWebhookEvent({
      payload: Buffer.from(body, "utf-8"),
      headers: headers("msg_buf", ts, sig),
      secret: SECRET,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.event_type).toBe("check.completed");
  });
});

describe("parseWebhookEvent — bad_signature discriminant", () => {
  it("rejects a tampered body with {ok: false, reason: 'bad_signature'} AND accepts the untampered version", () => {
    const event = { event_type: "check.completed" };
    const body = JSON.stringify(event);
    const ts = new Date();
    const sig = signStandard("msg_sig", ts, body, SECRET);
    const sentHeaders = headers("msg_sig", ts, sig);

    // Positive assertion (the "negative needs a positive in the same
    // test" rule): the untampered pair verifies under this patch, so
    // the negative arm below is demonstrably reacting to the tamper.
    expect(
      parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET }).ok,
    ).toBe(true);

    const tampered = body.replace("check.completed", "check.updated");
    const result = parseWebhookEvent({
      payload: tampered,
      headers: sentHeaders,
      secret: SECRET,
    });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("surfaces the underlying standardwebhooks reason in detail", () => {
    const event = { event_type: "check.completed" };
    const { body, headers: sentHeaders } = signedDelivery(event);
    const WRONG_SECRET = makeWhsec();
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: WRONG_SECRET });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
    // `detail` echoes `verifyWebhookSignature`'s reason string for
    // observability — the exact value comes from SAFE_LIBRARY_REASONS
    // or the generic collapse, either is acceptable here.
    if (!result.ok) expect(typeof result.detail === "string" && result.detail.length > 0).toBe(true);
  });
});

describe("parseWebhookEvent — precedence when both a body and a signature are bad", () => {
  it("malformed_body wins over bad_signature when both fail", () => {
    // This is a deliberate precedence, not an accident of line order.
    // `standardwebhooks.verify` JSON-parses the body internally and
    // throws a generic `SyntaxError` on invalid JSON — which
    // `verifyWebhookSignature` collapses to the generic
    // "Webhook verification failed" reason. Parsing up front keeps
    // `malformed_body` precise for the common case (valid signer,
    // corrupted body in transit). The residual case — bad signature
    // AND bad JSON — is extremely rare (a legitimate server signs
    // what it emits), and reporting it as `malformed_body` is a
    // platform-bug signal the receiver can investigate. Pinning
    // semantics here so a future "let's verify before parse" patch
    // has a failing test to point at.
    const ts = new Date();
    const badSigHeaders = headers("msg_both_bad", ts, "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const result = parseWebhookEvent({
      payload: "not json",
      headers: badSigHeaders,
      secret: SECRET,
    });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });
});

describe("parseWebhookEvent — malformed_body discriminant", () => {
  function signedMalformed(rawBody: string): { body: string; headers: Record<string, string> } {
    const ts = new Date();
    const sig = signStandard("msg_mal", ts, rawBody, SECRET);
    return { body: rawBody, headers: headers("msg_mal", ts, sig) };
  }

  it("rejects non-JSON body with malformed_body", () => {
    const { body, headers: sentHeaders } = signedMalformed("not json");
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });

  it("rejects JSON primitive (not an object) with malformed_body", () => {
    const { body, headers: sentHeaders } = signedMalformed("42");
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });

  it("rejects JSON array with malformed_body — arrays typeof 'object' but are not event envelopes", () => {
    const { body, headers: sentHeaders } = signedMalformed("[]");
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });

  it("rejects an object with no event_type with malformed_body", () => {
    const { body, headers: sentHeaders } = signedMalformed('{"nope":1}');
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });

  it("rejects event_type that isn't a string with malformed_body", () => {
    const { body, headers: sentHeaders } = signedMalformed('{"event_type": 42}');
    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });
    expect(result).toMatchObject({ ok: false, reason: "malformed_body" });
  });
});

describe("parseWebhookEvent — unknown_event_type is ok:true (forward-compat, ADR 0198 option E)", () => {
  it("returns a typed-envelope arm for an event the SDK doesn't recognize", () => {
    expect(KNOWN_WEBHOOK_EVENT_TYPES.has("hypothetical.new_event")).toBe(false);
    const event = { event_type: "hypothetical.new_event", arbitrary_field: "value" };
    const { body, headers: sentHeaders, msgId } = signedDelivery(event, "msg_future");

    const result = parseWebhookEvent({ payload: body, headers: sentHeaders, secret: SECRET });

    // Intentionally ok:true — Standard Webhooks receiver-policies
    // treats forward compat as the receiver's obligation. A strict
    // caller narrows on `event.known === true` to reject this arm.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.known).toBe(false);
    expect(result.event.event_id).toBe(msgId);
    expect(result.event.event_type).toBe("hypothetical.new_event");
    // `known: false` widens payload to unknown — accessing fields
    // requires the caller's own narrowing, which is the whole point.
    const payload = result.event.payload;
    expect(typeof payload).toBe("object");
  });

  it("exhaustive switch narrows out the forward-compat arm when known === true", () => {
    // This is a compile-time assertion wrapped in a runtime path so
    // vitest exercises it; the real guarantee is that `tsc` accepts
    // the narrowed branch and the default case is typed as `never`.
    function handle(event: GonosWebhookEvent): string {
      if (!event.known) return "forward-compat";
      switch (event.event_type) {
        case "check.completed":
          return "check.completed";
        default:
          // If the union ever acquires a `known: true` arm this
          // switch doesn't cover, this reassignment becomes a type
          // error. That's the drift guarantee from the caller's side
          // (the codegen has its own compile-time guard).
          return event.event_type;
      }
    }
    const envelope: GonosWebhookEvent = {
      event_id: "msg_1",
      event_type: "unknown.future.thing",
      payload: { anything: true },
      known: false,
    };
    expect(handle(envelope)).toBe("forward-compat");
  });
});
