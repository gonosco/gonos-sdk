import { Webhook, WebhookVerificationError } from "standardwebhooks";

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
  headers: Headers | Record<string, string | string[] | undefined>;
  /** The webhook endpoint's signing secret. */
  secret: string;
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
  // Standard Webhooks uses base64-encoded HMAC key material, optionally
  // prefixed with whsec_. Reject misconfigured keys before verification.
  if (!validSigningSecret(opts.secret)) {
    return { verified: false, reason: "Invalid webhook signing secret configuration" };
  }
  const flatHeaders = normalizeWebhookHeaders(opts.headers);
  if (!flatHeaders) {
    return { verified: false, reason: "Missing or ambiguous webhook headers" };
  }
  try {
    new Webhook(opts.secret).verify(opts.payload, flatHeaders);
    return { verified: true };
  } catch (e) {
    if (e instanceof WebhookVerificationError) {
      return { verified: false, reason: e.message };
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
