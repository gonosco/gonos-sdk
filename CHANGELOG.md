# Changelog

## Unreleased

### Added

- **`parseWebhookEvent(opts)`** — typed discriminated-union webhook
  parser (ADR 0198). Composes `verifyWebhookSignature` with a JSON
  parse + catalog-membership check so a receiver's
  `switch(event.event_type)` becomes exhaustive at compile time, in
  place of every integrator's hand-rolled `JSON.parse + as {...}`
  cast. Returns
  `{ok: true; event: GonosWebhookEvent} | {ok: false; reason:
  'bad_signature' | 'malformed_body' | 'unknown_event_type';
  detail?}` — distinct discriminants so observability can separate
  a receiver-config bug (`bad_signature`) from a platform bug
  (`malformed_body`) from an SDK-version lag
  (`unknown_event_type`). Addresses Selky's 2026-12-22 §3
  feedback; the sibling `verifyWebhookSignature` primitive is
  unchanged for callers who want verification without parsing.
- **`GonosWebhookEvent`** — discriminated union over every
  `WebhookEventType` value. Each known arm pairs its event_type
  discriminant with a typed payload from the OpenAPI
  `components/schemas` catalog (30 events have a typed `*Payload`
  schema today; the other 28 known arms carry `payload:
  Record<string, unknown>` — the discriminant is in the platform
  catalog even when the payload isn't typed in the spec). The
  forward-compat arm (`known: false`) keeps a 0.X SDK working
  against a 0.Y server that added a new event (Standard Webhooks
  receiver-policies guidance). Narrow on `event.known === true`
  for strict exhaustiveness.
- **`KNOWN_WEBHOOK_EVENT_TYPES`** — the runtime `ReadonlySet<string>`
  `parseWebhookEvent` branches on to set `known: true | false`.
  Exposed for compatibility probes — e.g. warn on a receiver
  registering for an event this SDK version doesn't yet type.
- **`ParseWebhookResult`** and **`ParseWebhookFailureReason`** — the
  result-object types for `parseWebhookEvent`.

- **`getConsentHostedUrl(response, options?)`** — defense-in-depth
  helper that validates a consent-session `hosted_url` before an
  integrator redirects a candidate to it. Mirrors
  `getIdentitySandboxHostedUrl`: same shape, same throw-on-invalid
  contract, different route. Enforces the server-side split-identifier
  shape per ADR 0216
  (`https://<gonos.co|*.gonos.co>/consent-flow?sid=<session_uuid>#token=<credential>`
  — no port, no userinfo, exact `/consent-flow` path, UUID `sid` in
  query, non-empty `token` in fragment). Pass `options.origin` to pin
  an exact origin (catches a sandbox URL smuggled into production).
  Returns a `URL`; `.href` is the canonical string. Addresses Selky's
  2026-12-22 §6 feedback.

### Changed

- **`getConsentHostedUrl` aligned to the ADR 0216 split-identifier URL
  form** (`?sid=<uuid>#token=<credential>`), in sync with
  `gonos/services/hosted_urls.py:consent_flow_url`. Fragments are now
  required (the credential lives in the fragment so it never reaches
  access logs or `Referer` headers); a URL in the legacy `?token=…`
  query form is rejected with an ADR-0216 error message so an
  integrator reusing a stored pre-ADR-0216 URL learns about it now
  rather than through a 4xx at the candidate's browser. The helper
  also validates `sid` is a UUID and that the query contains exactly
  one parameter. No live producers of the legacy form exist on gonos
  `main` (`consent_flow_url` only mints the split form post ADR 0216),
  but this is still a pre-1.0 breaking change to the helper's
  accepted input shape — an integrator who hand-built a query-form URL
  for testing will need to update their fixture.

- **OpenAPI contract synced to gonos main at
  [`c705e1bc1`](https://github.com/gonosco/gonos/commit/c705e1bc1).**
  Catches the SDK snapshot up to the schema changes landed upstream
  since `0144c42 Refresh 0.9.0 contract and remove obsolete webhook
  alias`. Additive: new schemas `ConsentFlowDisclosureBundle` (native-
  signing SDK beta per ADR 0213), `ConsumerAliasDedupMatch`,
  `ConsumerSupportCategory`, `ConsumerSupportReceipt`,
  `ConsumerSupportRequest`, `PublicContactRequest`,
  `SupportDiagnosticErrorCode`, `SupportDiagnosticsOptIn`; new
  `disclosure_bundle` field inlined on `ConsentSessionResponse`; new
  `client_token` field alias on `ConsentSessionResponse`
  ([ADR 0215 Follow-up #1](https://github.com/gonosco/gonos/blob/main/docs/decisions/0215-consent-session-credential-architecture.md))
  — read `client_token` in new integrations, the deprecated `token`
  alias still carries the same value; new
  `GET /consent-flow/by-session/{session_id}/branding` route
  ([ADR 0216](https://github.com/gonosco/gonos/blob/main/docs/decisions/0216-consent-flow-split-identifier-for-ssr-branding.md))
  for SSR branding prefetch from a session id (the rendezvous id in
  the split-identifier URL); refreshed `hosted_url` OpenAPI example
  reflecting the ADR-0216 split-identifier form. Subtractive: 15 v2
  consumer-portal paths (e.g.
  `/api/v2/consumer/kba/sessions/{session_id}/submit`,
  `/api/v2/consumer/me`, `/api/v2/consumer/reports`) removed from the
  public contract — none of them were wrapped by this SDK (grep in
  `src/` and `test/` confirms no references), so no consumer-facing
  type surface changes. `src/api.ts` regenerates on `prebuild` /
  `pretest` so no manual regeneration step for consumers.

- **OpenAPI contract synced to gonos main at
  [`a90fea0c0`](https://github.com/gonosco/gonos/commit/a90fea0c0).**
  Incremental catch-up since `c705e1bc1`. Three `summary` field
  reverts on the support-intake endpoints (`"…in Sandbox"` →
  `"…"`) — no operation/path/schema change. Additive: `503
  SERVICE_UNAVAILABLE` response documented on
  `POST /api/v2/consumer/support/requests` and
  `POST /api/v2/consumer/support/requests/public-contact` (gonos
  #3873 attachment-free support intake gating). No SDK surface
  changes — neither endpoint is wrapped by this SDK, 503 is
  additive to the existing response map. Supersedes stale
  auto-refresh PR #137.

## 0.9.0

**0.9.0 (pre-1.0 breaking cutover).** The planned breaking changes ship
together; one consolidated migration list below, per the hard-break
policy in [`docs/SDK_VERSIONING.md`](https://github.com/gonosco/gonos/blob/main/docs/SDK_VERSIONING.md)
(canonical) and ADR 0187.

### Breaking

- **Pagination triad (ADR 0185).** Every `list()` returns
  `Paginated<T>`, not a bare array. `stream()` is an
  `AsyncGenerator<T>` that walks pages lazily. `listAll()` collects
  with a default `maxItems = 10_000` cap that throws once exceeded.
  Migration: read `.items` off the paginated result; replace bare-array
  iteration with `for await (const x of client.X.stream())` or
  `await client.X.listAll({ maxItems: null })` to opt out of the cap
  if you were relying on unbounded collection. Covers `candidates`,
  `checks`, `disputes`, `consent`, `adverseActions`, `exports`,
  `webhooks`.

- **List method item types (ADR 0186).** Four `list()` methods now
  type to the server's per-operation list-item schema, not the detail
  schema:

  | Resource | Was | Now |
  |---|---|---|
  | `checks.list()` | `Paginated<CheckResponse>` | `Paginated<CheckListItem>` |
  | `disputes.list()` | `Paginated<DisputeResponse>` | `Paginated<OrgDisputeListItem>` |
  | `consent.list()` | `Paginated<ConsentSessionResponse>` | `Paginated<ConsentSessionListItem>` |
  | `adverseActions.list()` | `Paginated<AdverseActionResponse>` | `Paginated<AdverseActionListItem>` |

  Migration: if you read a detail-only field off a list item, fetch
  the detail via `client.X.get(id)`. **§1681m(a)/(b) adverse-action
  flows specifically:** the list item no longer carries
  `adverse_reasons` or `pre_notice_delivery`. Always call
  `client.adverseActions.get(id)` before `finalize()` or
  `resend_pre_notice()` — the bounce / delivery-status signal is
  detail-only, and acting on a list item would mean finalizing against
  an unverified delivery.

- **Resource namespace rename (ADR 0187).** `client.adverse_actions`
  → `client.adverseActions`. One identifier changes at every call
  site. No compat alias; the SDK is pre-1.0 and the migration cost is
  smaller than the carrying cost of a second surface. Python stays
  `client.adverse_actions` — idiomatic per language.

- **Public health contract synchronization.** The optional
  `integration_circuit_breakers` property is removed from `HealthCheckResponse`.
  Integrators should remove references to that field.

- **Adverse-action webhooks.** Removed the `AdverseActionCreatedPayload`
  type because the current API no longer advertises `adverse_action.created`.
  Update consumers to use the lifecycle events listed in the API catalog.

### Added

- **Identity Sandbox integration guide** with durable identifiers, verified
  callback setup, signed lifecycle notifications, scoped authoritative status
  reconciliation and credential separation. Added Identity-specific header
  adapter regression checks (#161, #162).

- Updated the retry-safe operation inventory from the authoritative public
  contract. Candidate upsert by external ID is no longer advertised as an
  automatically replay-safe write. This preserves the existing fail-closed
  behavior when a write outcome is uncertain.

- **`scripts/verify-openapi-sync.mjs`** — pre-publish gate that
  byte-compares the committed `openapi.json` against gonos main's
  current spec via the GitHub Contents API. Wired into
  `scripts/verify-package.sh` so a publish against a stale snapshot
  fails before the tarball is minted. Requires a read-only upstream Contents credential (gonos is private).
  CI and release build use the `GONOS_OPENAPI_READ_TOKEN` Actions secret.

- **Contract guard** (`test/list-item-schemas.test.ts`) — walks every
  `list()` method and asserts its declared item type matches
  `openapi.json`'s emitted `PaginatedResponse_X_` schema. A new
  paginated resource missing from the contract list reds the test.

- **Versioning + deprecation policy** section in `README.md` pointing
  at the canonical `docs/SDK_VERSIONING.md` on gonos.

### Not deprecated

The granular path (`candidates.create()` → `checks.create()` →
`consent.create()` → `checks.submit()`) remains fully supported — see
ADR 0188 (Python side) for the two-path design. Integrators needing
per-step control over candidate inspection or binding a new consent
session to an existing check row should keep using it.

## 0.8.0

- **BREAKING CHANGE:** drop `paths`, `operations`, `ResponseBody` and
  `RequestBody` from the public type surface (ADR 0183). The named aliases
  in `api-types.ts` are the only typed way to describe a response or
  request body; `components["schemas"]["..."]` remains available for shapes
  without an alias. Published tarball drops from 3,058 KB unpacked to
  881 KB (-71.2%). Migration for consumers who imported `paths` or
  `operations`: `npx openapi-typescript openapi.json -o my-raw-types.ts`
  against the spec shipped in this repo. Nine new return-type aliases
  exported (`CertificationResponse`, `DashboardResponse`, `TimeseriesResponse`,
  `CandidateListPage`, `WebhookEndpointPage`, `UsageSummaryResponse`,
  `WebhookDeliveryListResponse`, `WebhookReplayResponse`, `EnvironmentResponse`).

- **Breaking:** require an explicit permissible purpose and affirmative
  certification when creating checks; require the canonical certification hash
  for employment. Add `checks.getCertification()` and document the separate
  applicant consent and authoritative submission flow. Do not publish without
  migration and compliance review.

- Harden credential-bearing request destination and header validation; prevent
  redirects and accidental key inspection. Require HTTPS except loopback.
- Fail closed on invalid webhook signing secrets and ambiguous headers; support
  Fetch Headers for server-side edge receivers.

- Apply request deadlines through response body reads and expose `RequestTimeoutError`.
- Preserve typed HTTP errors and correlation IDs when error payloads are missing or malformed.
- Add authenticated `health()` and candidate `stream()` and `listAll()` helpers.
- Use OpenAPI response types and document required scopes for webhook methods.
- Add public analytics and usage methods and deprecate five methods tied to custom deployments.
- Check SDK paths and methods against OpenAPI, maintain one schema refresh PR, and smoke-test the package on Node 18, Node 24, and Deno 2.

- **Breaking generated type changes:** synchronize the public OpenAPI contract;
  bounded analytics, adjudication and sandbox webhook lists now use `items`
  and `total`, with `total_checks` for the purpose breakdown aggregate.
  The removed v2 webhook-domain alias has a canonical v2 verified-domains
  endpoint. See the README migration table. Require a compatibility-aware
  versioned release before publishing; this change does not publish the SDK.

## 0.7.0

- Added the typed Identity sandbox client for verification creation, hosted handoff, authoritative status, and callback and webhook setup.
- Added an exact-origin helper for hosted handoffs and signature verification for synthetic Identity lifecycle notifications.
- Added typed webhook catalog and endpoint subscription operations.

## 0.6.3

- Document server-selected disclosures for hosted consent, expose the typed
  `DISCLOSURE_VERSION_UNKNOWN` error, and verify both in the packed SDK.

## 0.6.2

- Infer the default API host from the key prefix. Sandbox keys use
  `sandbox-api.gonos.co` and live keys use `api.gonos.co`.
- Export `EnvironmentMismatchError` for explicit cross-environment Gonos
  host configuration. The SDK checks before sending a request.
- Document ESM imports for QA scripts in a monorepo.

## 0.6.1

- Fixed the API routes used by `webhooks.list()`, `webhooks.create()`, and
  `webhooks.delete()`.
- Documented webhook scopes, reachability pings, signed endpoint verification,
  and sandbox delivery.

## 0.6.0

- Added typed hosted consent flow information, including the branding route
  for server-rendered integrations.
