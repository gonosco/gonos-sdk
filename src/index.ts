/**
 * Gonos SDK — TypeScript client for the background-check API.
 *
 * Mirrors the Python SDK (`sdk/src/gonos_sdk/`) so docs and examples are
 * cross-compatible. Designed to run in Node ≥ 18 and modern browsers.
 *
 * Quick start:
 *   import { GonosClient } from "@gonos/sdk";
 *   const client = new GonosClient({ apiKey: process.env.GONOS_API_KEY! });
 *   const candidate = await client.candidates.create({
 *     first_name: "Jane",
 *     last_name: "Doe",
 *     email: "jane@example.com",
 *   });
 *   // Retrieve and present checks.getCertification("employment") to the
 *   // authorized requesting party. After recording their actual affirmation,
 *   // use their recorded certification hash. See the README for consent.
 *   // Never submit a check before the required consent is signed.
 *
 * For endpoints not yet wrapped by a resource, use the low-level
 * `client.request(...)`. Optionally run `npm run generate` to emit
 * `src/api.d.ts` from the committed OpenAPI artifact for fully-typed
 * raw requests.
 */

export { GonosClient, type GonosClientOptions, type GonosHealthResponse } from "./client.js";
export { type RetryPolicy, DEFAULT_RETRY_POLICY } from "./_retry.js";
export * from "./errors.js";
export * from "./models.js";
// Typed request/response aliases generated from openapi.json — the
// spec-accurate shapes for every operation. Prefer these over the
// hand-written models when you need field-level accuracy (e.g. which
// fields are nullable, which are optional). See src/api-types.ts.
export * from "./api-types.js";
// Lifecycle status enums vendored from openapi.json's component
// schemas (Selky item J — gonos#3477 Python mirror). Each export is
// a value-and-type pair: ``CheckStatus.COMPLETED`` reads as the string
// constant, and ``CheckStatus`` used as a type is the string union.
export * from "./statuses.generated.js";
export {
  verifyWebhookSignature,
  verifyIdentitySandboxWebhook,
  isGonosWebhookPing,
  parseWebhookEvent,
  type IdentitySandboxLifecycleEvent,
  type ParseWebhookResult,
  type ParseWebhookFailureReason,
  Webhook,
  WebhookVerificationError,
  type VerifyWebhookOptions,
  type VerifyWebhookResult,
  type WebhookHeaders,
} from "./webhooks.js";
export {
  type GonosWebhookEvent,
  KNOWN_WEBHOOK_EVENT_TYPES,
} from "./webhook-events.generated.js";

// Resource classes and their parameter types.
export {
  CandidatesResource,
  type CandidateCreateParams,
  type CandidateListParams,
} from "./resources/candidates.js";
export { ChecksResource, type CheckCreateParams } from "./resources/checks.js";
export { ConsentResource, getConsentHostedUrl, type ConsentCreateParams } from "./resources/consent.js";
export { ReportsResource } from "./resources/reports.js";
export {
  AdverseActionsResource,
  type AdverseActionCreateParams,
} from "./resources/adverse_actions.js";
export { DisputesResource, type DisputeCreateParams } from "./resources/disputes.js";
export { WebhooksResource } from "./resources/webhooks.js";
export { AnalyticsResource } from "./resources/analytics.js";
export { UsageResource } from "./resources/usage.js";
export { BillingResource } from "./resources/billing.js";
export { ExportsResource, type ExportCreateParams } from "./resources/exports.js";

export { IdentitySandboxResource, getIdentitySandboxHostedUrl } from "./resources/identity-sandbox.js";
