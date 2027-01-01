import { Webhook, WebhookVerificationError } from "standardwebhooks";

// Internal use only — the public re-export lives in ``src/index.ts`` so
// there is exactly one import path for consumers. A duplicate re-export
// here would create two entry points for the same symbol and force any
// future rename to update both (review finding 1 on gonos-sdk#169).
import {
  type GonosWebhookEvent,
  KNOWN_WEBHOOK_EVENT_TYPES,
} from "./webhook-events.generated.js";

/**
 * Re-exports from the ``standardwebhooks`` npm library, which implements the
 * `Standard Webhooks spec <https://www.standardwebhooks.com/>`_. Gonos emits
 * spec-conformant ``webhook-id`` / ``webhook-timestamp`` / ``webhook-signature``
 * headers, so any Standard Webhooks library in any language verifies our
 * events without hand-rolled crypto.
 *
 * Prefer the ``verifyWebhookSignature`` wrapper below unless you want the
 * library's raw ``Webhook`` class (which throws on failure and returns the
 * parsed payload on success).
 */
export { Webhook, WebhookVerificationError };

export type WebhookHeaders = Headers | Record<string, string | string[] | undefined>;

export interface VerifyWebhookOptions {
  /**
   * Raw request body — usually ``req.rawBody`` (Express with
   * ``express.raw``), or the string you read straight off the request
   * stream. Parsed JSON is NOT the same and will not verify.
   */
  payload: string | Buffer;
  /**
   * Request headers — must include ``webhook-id``, ``webhook-timestamp``,
   * and ``webhook-signature`` (lowercase per the Standard Webhooks spec).
   * Pass ``req.headers`` directly; header names are case-insensitive.
   */
  headers: WebhookHeaders;
  /**
   * The webhook endpoint's signing secret. The common case.
   *
   * Exactly one of ``secret`` or ``secrets`` must be supplied; passing
   * both throws ``TypeError`` so a rotation-time copy-paste that left
   * the old kwarg in cannot silently prefer one.
   */
  secret?: string;
  /**
   * Rotation candidates — tried in order, verifies on the first match
   * (Selky's 2026-12-17 feedback item K). Standard Webhooks' own
   * rotation story puts multiple signatures on a single header pair;
   * this is the receiver-side twin for the shape where operations hold
   * the primary and a rolling fallback in separate env vars
   * (``GONOS_WEBHOOK_SECRET`` / ``GONOS_WEBHOOK_SECRET_PREVIOUS``). Pass
   * both; the current secret verifies normally, a legacy signature on a
   * replayed event still verifies against its old secret, and the
   * receiver never needs two try/except sites at the call site.
   */
  secrets?: readonly string[];
}

/** Discriminated result — the ``reason`` field lets receivers distinguish a
 * hostile forgery (log + alert) from a legitimate late retry (log + drop). */
export type VerifyWebhookResult =
  | { verified: true }
  | { verified: false; reason: string };

/**
 * Verify a Gonos webhook using the Standard Webhooks reference library.
 *
 * Returns ``{ verified: true }`` on match, ``{ verified: false, reason }``
 * otherwise. Wraps ``standardwebhooks`` so callers don't have to catch a
 * thrown ``WebhookVerificationError`` and can branch on ``reason``.
 *
 * ```ts
 * app.post("/gonos", express.raw({ type: "application/json" }), (req, res) => {
 *   const result = verifyWebhookSignature({
 *     payload: req.body,
 *     headers: req.headers as Record<string, string>,
 *     secret: process.env.GONOS_WEBHOOK_SECRET!,
 *   });
 *   if (!result.verified) {
 *     console.warn("webhook rejected:", result.reason);
 *     return res.status(401).end();
 *   }
 *   // ... handle the parsed event
 * });
 * ```
 *
 * Header names accepted by the underlying library are lowercase
 * (``webhook-id``, ``webhook-timestamp``, ``webhook-signature``).
 * Node and most frameworks normalize header keys to lowercase — if you
 * hand-build the headers dict, use lowercase keys.
 */
export function verifyWebhookSignature(opts: VerifyWebhookOptions): VerifyWebhookResult {
  const secret = opts.secret;
  const secrets = opts.secrets;
  if (secret !== undefined && secrets !== undefined) {
    throw new TypeError(
      "verifyWebhookSignature: pass either `secret` or `secrets`, not both.",
    );
  }
  if (secret === undefined && secrets === undefined) {
    throw new TypeError(
      "verifyWebhookSignature: `secret` or `secrets` is required.",
    );
  }

  // Single-secret path preserved byte-for-byte from the pre-rotation
  // shape, so the existing error-precedence (invalid secret before
  // invalid headers) survives for the common case.
  if (secret !== undefined) {
    if (!validSigningSecret(secret)) {
      return { verified: false, reason: "Invalid webhook signing secret configuration" };
    }
    const flatHeaders = normalizeWebhookHeaders(opts.headers);
    if (!flatHeaders) {
      return { verified: false, reason: "Missing or ambiguous webhook headers" };
    }
    return verifyNormalized(opts.payload, flatHeaders, secret);
  }

  // Multi-secret rotation path. An empty ``secrets=[]`` is caller error,
  // not a malformed webhook: rotation-time misconfig (both env vars
  // unset) fails with the same ``reason`` the single-secret path uses
  // for bad secrets, rather than returning "no matching signature" which
  // reads as a server auth bug.
  // TS types forbid non-arrays, but JS callers can pass anything — a
  // ``Set``, generator, or stray string would make ``.every`` throw an
  // uncaught ``TypeError`` from inside the verifier. Match the Python
  // mirror's fail-closed stance (``tuple(secrets or ())``) with an
  // explicit shape check that returns the same invalid-secret reason.
  if (!Array.isArray(secrets)) {
    return { verified: false, reason: "Invalid webhook signing secret configuration" };
  }
  const candidates = secrets;
  if (candidates.length === 0 || !candidates.every(validSigningSecret)) {
    return { verified: false, reason: "Invalid webhook signing secret configuration" };
  }
  const flatHeaders = normalizeWebhookHeaders(opts.headers);
  if (!flatHeaders) {
    return { verified: false, reason: "Missing or ambiguous webhook headers" };
  }
  let lastResult: VerifyWebhookResult = { verified: false, reason: "Webhook verification failed" };
  for (const candidate of candidates) {
    const result = verifyNormalized(opts.payload, flatHeaders, candidate);
    if (result.verified) {
      return result;
    }
    lastResult = result;
  }
  return lastResult;
}

/**
 * Known, fixed library diagnostics it is safe to expose verbatim. Mirrors
 * the Python side's ``safe_reasons`` set. A future ``standardwebhooks``
 * version could embed arbitrary signature/payload text in an exception
 * message — collapse anything outside this set to the generic reason so
 * an untrusted error path cannot leak input back to the caller, and so
 * cross-language ``result.reason`` equality remains stable.
 */
const SAFE_LIBRARY_REASONS: ReadonlySet<string> = new Set([
  "Message timestamp too old",
  "Message timestamp too new",
  "Invalid Signature Headers",
  "Missing required headers",
  "No matching signature found",
]);

function verifyNormalized(
  payload: string | Buffer,
  flatHeaders: Record<string, string>,
  secret: string,
): VerifyWebhookResult {
  try {
    new Webhook(secret).verify(payload, flatHeaders);
    return { verified: true };
  } catch (e) {
    if (e instanceof WebhookVerificationError) {
      const reason = SAFE_LIBRARY_REASONS.has(e.message)
        ? e.message
        : "Webhook verification failed";
      return { verified: false, reason };
    }
    // Malformed input or a dependency error cannot become a valid event.
    // Do not expose the signature, payload or secret via exception messages.
    return { verified: false, reason: "Webhook verification failed" };
  }
}

function validSigningSecret(secret: string): boolean {
  if (typeof secret !== "string") return false;
  const value = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    return atob(value).length > 0;
  } catch {
    return false;
  }
}

const SECURITY_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature"] as const;

/**
 * The admin-UI test-delivery header. Set to the literal string ``"true"``
 * by the server's admin webhooks route. Lowercase here because
 * ``isGonosWebhookPing`` normalises names case-insensitively, as HTTP
 * demands.
 */
const PING_HEADER = "x-gonos-ping";
const PING_TRUTHY_VALUES: readonly string[] = ["true", "1", "yes"];

/**
 * Whether this delivery is a test ping from the Gonos admin UI
 * (Selky's 2026-12-17 integrator feedback item K).
 *
 * The admin UI sends ``X-Gonos-Ping: true`` on test deliveries so
 * receivers may skip side effects (no ATS create, no database write)
 * without rejecting the event. Every integrator was hand-rolling the
 * detection; this centralises the check so a future server change
 * (e.g., a new truthy value) propagates through one place.
 *
 * Case-insensitive on the header name, like HTTP. Accepts ``"true"``,
 * ``"1"``, ``"yes"`` as truthy; anything else — including missing,
 * empty, or unexpected values — returns ``false``.
 *
 * **Verify signatures before trusting this value.** A ping is a
 * DELIVERY property, not an identity claim; a hostile sender can set
 * any header. The pattern is: verify the signature, check for ping,
 * then decide whether to apply side effects.
 */
export function isGonosWebhookPing(headers: WebhookHeaders | unknown): boolean {
  if (!headers || typeof headers !== "object") return false;
  const entries = headers instanceof Headers
    ? [...headers.entries()]
    : Object.entries(headers as Record<string, string | string[] | undefined>);
  for (const [name, input] of entries) {
    if (typeof name !== "string" || name.toLowerCase() !== PING_HEADER) continue;
    if (input === undefined) return false;
    // Multiple values on the ping header are ambiguous — reject rather
    // than pick one. Matches ``normalizeWebhookHeaders`` discipline.
    if (Array.isArray(input)) {
      if (input.length !== 1) return false;
      const single = input[0];
      if (typeof single !== "string") return false;
      return PING_TRUTHY_VALUES.includes(single.trim().toLowerCase());
    }
    if (typeof input !== "string") return false;
    return PING_TRUTHY_VALUES.includes(input.trim().toLowerCase());
  }
  return false;
}

function normalizeWebhookHeaders(headers: VerifyWebhookOptions["headers"]): Record<string, string> | null {
  if (!headers || typeof headers !== "object") return null;
  const entries = headers instanceof Headers
    ? [...headers.entries()]
    : Object.entries(headers);
  const flat: Record<string, string> = {};
  for (const [name, input] of entries) {
    const key = name.toLowerCase();
    if (!SECURITY_HEADERS.some(header => header === key) || input === undefined) continue;
    // Multiple authentication header values are ambiguous. Rotation uses a
    // single signature header with space-separated signatures, not duplicates.
    if (Object.hasOwn(flat, key) || (Array.isArray(input) && input.length !== 1)) return null;
    const value = Array.isArray(input) ? input[0] : input;
    if (typeof value !== "string" || !value.trim()) return null;
    if ((key === "webhook-id" || key === "webhook-timestamp") && value.includes(",")) return null;
    flat[key] = value;
  }
  return SECURITY_HEADERS.every(key => Object.hasOwn(flat, key)) ? flat : null;
}

/** Schema-v1 notification. Reconcile with the scoped GET before using a result. */
export interface IdentitySandboxLifecycleEvent {
  event_id: string;
  event_type: "identity.sandbox.lifecycle";
  schema_version: 1;
  organization_id: string;
  verification_id: string;
  attempt_id: string;
  revision: number;
  lifecycle: string;
  status: string;
  occurred_at: string;
  synthetic: true;
  environment: "sandbox";
}

/** Verify the raw body and return a synthetic lifecycle notification. */
export function verifyIdentitySandboxWebhook(
  options: VerifyWebhookOptions,
): IdentitySandboxLifecycleEvent | null {
  if (!verifyWebhookSignature(options).verified) return null;
  try {
    const value = JSON.parse(options.payload.toString()) as IdentitySandboxLifecycleEvent | null;
    const id = normalizeWebhookHeaders(options.headers)?.["webhook-id"];
    if (
      value?.event_type !== "identity.sandbox.lifecycle" ||
      value.schema_version !== 1 ||
      value.synthetic !== true ||
      value.environment !== "sandbox" ||
      typeof value.event_id !== "string" ||
      value.event_id !== id ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      ![value.organization_id, value.verification_id, value.attempt_id].every(
        (field) => typeof field === "string" && field.length > 0,
      ) ||
      typeof value.lifecycle !== "string" ||
      typeof value.status !== "string" ||
      typeof value.occurred_at !== "string" ||
      !Number.isFinite(Date.parse(value.occurred_at))
    ) return null;
    return value;
  } catch {
    return null;
  }
}

/** Why each failure arm is a distinct discriminant. `bad_signature` is a
 *  receiver-configuration problem (wrong secret, header tamper, or replay
 *  outside the spec's clock window); `malformed_body` is a platform bug
 *  (valid signature over something that isn't a Gonos event); and
 *  `unknown_event_type` is an SDK-version lag (the platform shipped a new
 *  event this SDK hasn't regenned against yet). Receivers emit distinct
 *  metrics and runbook responses per cause, which ``{verified: false,
 *  reason: string}`` — the shape ``verifyWebhookSignature`` already returns
 *  — can't do because the cause isn't in the discriminant. */
export type ParseWebhookFailureReason =
  | "bad_signature"
  | "malformed_body"
  | "unknown_event_type";

/** Discriminated result of ``parseWebhookEvent``. Narrow on ``result.ok``;
 *  the failure arm's ``reason`` distinguishes the three causes above. */
export type ParseWebhookResult =
  | { ok: true; event: GonosWebhookEvent }
  | { ok: false; reason: ParseWebhookFailureReason; detail?: string };

/**
 * Verify a Gonos webhook AND narrow its payload to a typed discriminated
 * union over ``WebhookEventType`` (ADR 0198).
 *
 * Composes ``verifyWebhookSignature`` (sibling primitive, unchanged) with a
 * JSON parse + catalog-membership check, so the integrator gets a single
 * ``switch(event.event_type)`` with compile-time exhaustiveness instead of
 * a hand-rolled ``JSON.parse + as`` cast. The single-event precedent is
 * ``verifyIdentitySandboxWebhook`` above — this generalizes that shape
 * across the 30+ event catalog.
 *
 * ```ts
 * app.post("/gonos", express.raw({ type: "application/json" }), (req, res) => {
 *   const result = parseWebhookEvent({
 *     payload: req.body,
 *     headers: req.headers as Record<string, string>,
 *     secret: process.env.GONOS_WEBHOOK_SECRET!,
 *   });
 *   if (!result.ok) {
 *     console.warn("webhook rejected:", result.reason);
 *     return res.status(result.reason === "bad_signature" ? 401 : 400).end();
 *   }
 *   switch (result.event.event_type) {
 *     case "check.completed":
 *       // result.event.payload narrowed to CheckCompletedPayload
 *       return res.status(200).end();
 *     default:
 *       // Unknown-future event or known-but-not-yet-handled — respond 200
 *       // so Standard Webhooks doesn't retry.
 *       return res.status(200).end();
 *   }
 * });
 * ```
 *
 * ``event_id`` on the parsed envelope is the ``webhook-id`` header value.
 * No ``*Payload`` schema declares an ``event_id`` field, and reading a
 * header post-signature-verify is safe — the signature covers that
 * header, so a forged id would have failed ``verifyWebhookSignature``.
 *
 * Unknown event types are ``ok: true`` with ``event.known === false``
 * (ADR 0198 option E: forward compat). A 0.X SDK keeps working against a
 * 0.Y server that added a new event, and a receiver that wants strict
 * exhaustiveness narrows on ``event.known === true`` to drop the forward-
 * compat arm.
 */
export function parseWebhookEvent(opts: VerifyWebhookOptions): ParseWebhookResult {
  // JSON.parse first, signature verify second. ``standardwebhooks``'s
  // ``Webhook.verify`` parses JSON internally and throws a generic
  // ``SyntaxError`` on invalid JSON — which ``verifyWebhookSignature``
  // catches and collapses to the generic "verification failed" reason.
  // That collapse means a correctly-signed-but-malformed-body delivery
  // would be indistinguishable from a bad signature at this layer.
  // Parsing up front keeps the three failure discriminants precise:
  // malformed_body catches JSON issues before signature verification
  // runs, and a body that survives ``JSON.parse`` no longer trips the
  // library's inner parse, so any residual ``verified: false`` is a
  // real HMAC / timestamp / header problem.
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      typeof opts.payload === "string" ? opts.payload : opts.payload.toString("utf-8"),
    );
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: "malformed_body", detail };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "malformed_body", detail: "payload is not a JSON object" };
  }
  const eventType = (parsed as { event_type?: unknown }).event_type;
  if (typeof eventType !== "string") {
    return { ok: false, reason: "malformed_body", detail: "payload has no event_type discriminant" };
  }

  const verification = verifyWebhookSignature(opts);
  if (!verification.verified) {
    return { ok: false, reason: "bad_signature", detail: verification.reason };
  }

  // Header normalization already succeeded inside
  // ``verifyWebhookSignature`` above. Re-call here to pull ``webhook-id``
  // as ``event_id`` — cheap (a three-key build) and keeps
  // ``parseWebhookEvent`` composable on the public primitive without
  // exporting the normalizer.
  const flatHeaders = normalizeWebhookHeaders(opts.headers);
  if (!flatHeaders) {
    // Practically unreachable: verification succeeded, which means the
    // normalizer returned a value on the call above. Keep the guard so
    // a future change to ``verifyWebhookSignature``'s contract can't
    // produce a typed event with a missing ``event_id``.
    return { ok: false, reason: "malformed_body", detail: "missing webhook-id header" };
  }
  const eventId = flatHeaders["webhook-id"];

  if (!KNOWN_WEBHOOK_EVENT_TYPES.has(eventType)) {
    // Option E (forward compat): hand the caller a typed-envelope arm so
    // the receiver can log + 200 rather than erroring. A strict caller
    // narrows on ``event.known === true`` to reject this arm at compile
    // time. Distinct discriminant lets observability separate "SDK lag"
    // from "bad signature" / "bad body".
    return {
      ok: true,
      event: {
        event_id: eventId,
        event_type: eventType,
        payload: parsed,
        known: false,
      },
    };
  }
  // ``parsed`` is the wire body; every typed ``*Payload`` schema declares
  // ``event_type`` as a const, so structural narrowing on the arm holds.
  // The ``as GonosWebhookEvent`` cast is scoped to this single assignment
  // because TypeScript can't prove the payload's full shape from a
  // catalog-membership check alone — runtime field validation is not in
  // scope here (matches the Python side's discriminator-only narrowing).
  return {
    ok: true,
    event: {
      event_id: eventId,
      event_type: eventType,
      payload: parsed,
      known: true,
    } as GonosWebhookEvent,
  };
}
