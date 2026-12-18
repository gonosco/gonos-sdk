# Changelog

## Unreleased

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
