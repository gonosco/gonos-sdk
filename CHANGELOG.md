# Changelog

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
