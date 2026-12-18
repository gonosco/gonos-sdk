/**
 * Typed convenience aliases over the auto-generated ``api.ts``.
 *
 * ``api.ts`` is emitted by ``openapi-typescript`` from the committed
 * ``openapi.json`` (run ``make sdk-api-types`` from the repo root) and
 * post-processed by ``scripts/strip-paths-operations.mjs`` to drop
 * ``paths`` and ``operations`` from the shipped type graph (ADR 0183).
 * What remains is the ``components`` tree — the full schema catalog,
 * reachable as ``components["schemas"]["..."]``.
 *
 * The aliases below wrap that in short names an integrator can import
 * directly:
 *
 *     import type { CandidateCreateBody, CandidateResponse } from "@gonos/sdk";
 *
 * If a shape you need isn't aliased yet, reach into ``components``
 * yourself — the raw tree is also re-exported from the package root.
 * If you need the raw path × method × schema graph (e.g. to generate
 * your own typed client), run ``npx openapi-typescript openapi.json``
 * against the spec committed in this repo.
 */

import type { components } from "./api.js";

/** OpenAPI component schema catalog. Prefer the named aliases below. */
export type { components } from "./api.js";

// ---------------------------------------------------------------------------
// Reusable schema aliases — pull the most common request/response shapes.
// Prefer these over reaching into ``components["schemas"][…]`` yourself:
// the aliases stay stable even if openapi-typescript changes its output
// shape, and IDE autocomplete on ``@gonos/sdk`` surfaces them directly.
// ---------------------------------------------------------------------------

type Schemas = components["schemas"];

// Candidates
export type CandidateCreateBody = Schemas["CandidateCreate"];
export type CandidateUpdateBody = Schemas["CandidateUpdate"];
export type CandidateResponse = Schemas["CandidateResponse"];
export type CandidateDetailResponse = Schemas["CandidateDetailResponse"];
export type CandidateListItem = Schemas["CandidateListItem"];

// Checks
export type CheckCreateBody = Schemas["CheckCreate"];
export type CheckResponse = Schemas["CheckResponse"];
/** Per-operation list-item for ``GET /api/v1/checks`` (ADR 0186). Narrower
 * than :type:`CheckResponse` — fetch the detail via ``checks.get(id)``. */
export type CheckListItem = Schemas["CheckListItem"];

// Consent
export type ConsentSessionCreateBody = Schemas["ConsentSessionCreate"];
export type ConsentSessionResponse = Schemas["ConsentSessionResponse"];
/** Per-operation list-item for ``GET /api/v1/consent-sessions`` (ADR 0186). */
export type ConsentSessionListItem = Schemas["ConsentSessionListItem"];
export type ConsentSigningAttempt = Schemas["ConsentSigningAttempt"];
export type HostedConsentStatusResponse = Schemas["HostedConsentStatusResponse"];
export type ConsentSessionResumeResponse = Schemas["ConsentSessionResumeResponse"];

// Reports
export type ReportResponse = Schemas["ReportResponse"];

// Adverse actions
export type AdverseActionCreateBody = Schemas["AdverseActionCreate"];
export type AdverseActionResponse = Schemas["AdverseActionResponse"];
/** Per-operation list-item for ``GET /api/v1/adverse-actions`` (ADR 0186). */
export type AdverseActionListItem = Schemas["AdverseActionListItem"];

// Disputes
export type DisputeCreateBody = Schemas["DisputeCreate"];
export type DisputeResponse = Schemas["DisputeResponse"];
/** Per-operation list-item for ``GET /api/v1/disputes`` (ADR 0186). */
export type OrgDisputeListItem = Schemas["OrgDisputeListItem"];

// Webhooks
export type WebhookEndpointCreateBody = Schemas["WebhookEndpointCreate"];
export type WebhookEndpointResponse = Schemas["WebhookEndpointResponse"];
export type WebhookEndpointCreateResponse = Schemas["WebhookEndpointCreateResponse"];
export type WebhookEndpointUpdateBody = Schemas["WebhookEndpointUpdate"];
export type WebhookEventPage = Schemas["PaginatedResponse_WebhookEventInfo_"];
export type WebhookDeliveryPage = Schemas["PaginatedResponse_WebhookDeliveryListItem_"];
export type WebhookDeliveryResponse = Schemas["WebhookDeliveryResponse"];
export type WebhookVerifyResponse = Schemas["WebhookVerifyResponse"];
export type WebhookTestResponse = Schemas["WebhookTestResponse"];
export type WebhookDeliveryListResponse = Schemas["PaginatedResponse_WebhookDeliveryListItem_"];
export type WebhookReplayResponse = Schemas["StatusResponse"];

export type EnvironmentResponse = Schemas["EnvironmentResponse"];

/**
 * Every ``event_type`` value the API can emit on a webhook. Import into a
 * ``switch (event.event_type)`` and TypeScript enforces exhaustiveness —
 * a new event type added server-side becomes a compile error at every
 * consumer, instead of silently falling through to ``default``.
 *
 *     import type { WebhookEventType } from "@gonos/sdk";
 *
 *     function handle(event: { event_type: WebhookEventType }) {
 *       switch (event.event_type) {
 *         case "check.completed": ...
 *         case "consent_session.completed": ...
 *         // ...every other case...
 *         default: {
 *           const _exhaustive: never = event.event_type;
 *           throw new Error(`unhandled event: ${_exhaustive}`);
 *         }
 *       }
 *     }
 */
export type WebhookEventType = Schemas["WebhookEventType"];

// Typed payload shapes for the subset of events the API emits with a
// specific schema. Events not listed here carry a payload of the generic
// ``WebhookPayloadCatalog`` shape — inspect ``event_type`` and cast if
// you need typed access to fields specific to a payload we haven't
// carved out yet.
export type CheckCompletedPayload = Schemas["CheckCompletedPayload"];
export type CheckUpdatedPayload = Schemas["CheckUpdatedPayload"];
export type ConsentSignedPayload = Schemas["ConsentSignedPayload"];
export type ReportReadyPayload = Schemas["ReportReadyPayload"];
export type AdverseActionCreatedPayload = Schemas["AdverseActionCreatedPayload"];
export type AdverseActionPreNoticeSentPayload = Schemas["AdverseActionPreNoticeSentPayload"];
export type AdverseActionFinalizedPayload = Schemas["AdverseActionFinalizedPayload"];
export type AdverseActionCompletedPayload = Schemas["AdverseActionCompletedPayload"];
/** @deprecated Use AdverseActionCompletedPayload. */
export type AdverseActionFinalNoticeSentPayload = AdverseActionCompletedPayload;
export type DisputeSubmittedPayload = Schemas["DisputeSubmittedPayload"];
export type DisputeResolvedPayload = Schemas["DisputeResolvedPayload"];
export type WebhookPayloadCatalog = Schemas["WebhookPayloadCatalog"];

// Exports
export type ExportCreateBody = Schemas["ExportJobCreate"];
export type ExportResponse = Schemas["ExportJobResponse"];

// Reports / check items
export type CheckItemResponse = Schemas["CheckItemResponse"];

/**
 * Disposition assigned to a completed background check report. Emitted on
 * webhook payloads (``check.completed``, ``report.ready``) and returned
 * from ``client.checks.get()``. Same vocabulary in sandbox and production
 * (per Selky #733 alignment — sandbox now goes through the same
 * adjudicator as production, triggered via ``SANDBOX*`` last-name
 * prefixes rather than a separate header vocabulary).
 */
export type CheckDisposition = Schemas["ReportDisposition"];

// Billing
export type InvoiceResponse = Schemas["InvoiceResponse"];

// Common error envelope — every 4xx/5xx returns this shape.
export type ErrorEnvelope = Schemas["ErrorResponse"];

// ---------------------------------------------------------------------------
// Resource-method return types (ADR 0183). One alias per public resource
// method return; resource files import these rather than reaching into
// ``components["schemas"]["..."]`` with awkward openapi-generated names
// like ``gonos__api__v1__certifications__CertificationResponse`` or
// ``PaginatedResponse_CandidateListItem_``. The drift gate in
// ``test/api-types-aliases.test.ts`` asserts every ``Schemas["..."]``
// key below exists in the current spec.
// ---------------------------------------------------------------------------

export type CertificationResponse = Schemas["gonos__api__v1__certifications__CertificationResponse"];
export type DashboardResponse = Schemas["DashboardResponse"];
export type TimeseriesResponse = Schemas["TimeseriesResponse"];
export type CandidateListPage = Schemas["PaginatedResponse_CandidateListItem_"];
export type WebhookEndpointPage = Schemas["PaginatedResponse_WebhookEndpointResponse_"];
/** ``/api/v1/usage/summary`` returns ``null`` for orgs with no billable usage this period. */
export type UsageSummaryResponse = Schemas["UsageSummaryResponse"] | null;

// Identity sandbox
export type IdentitySandboxCreateRequest = Schemas["IdentitySandboxCreateRequest"];
export type IdentitySandboxCreatedResponse = Schemas["IdentitySandboxCreatedResponse"];
export type IdentitySandboxStatusResponse = Schemas["IdentitySandboxStatusResponse"];
export type IdentitySandboxHandoffResponse = Schemas["IdentitySandboxHandoffResponse"];
export type IdentitySandboxHandoffRedeemedResponse = Schemas["IdentitySandboxHandoffRedeemedResponse"];
export type IdentitySandboxReturnURLChallengeResponse = Schemas["IdentitySandboxReturnURLChallengeResponse"];
