# @gonos/sdk

Node.js / TypeScript client for the [Gonos](https://gonos.co) background-check
API. Mirrors the Python SDK shape so docs and examples translate 1:1.

## Status

Typed resource namespaces (`client.candidates`, `client.checks`,
`client.consent`, `client.reports`, `client.adverseActions`,
`client.disputes`, `client.webhooks`, `client.billing`, `client.analytics`,
`client.exports`, `client.usage`, `client.identitySandbox`) mirror the Python SDK 1:1, alongside the
typed error hierarchy and request lifecycle. For endpoints not yet wrapped by
a resource, the low-level `client.request(...)` remains available (optionally
typed via named aliases or `components`, see below).

## Install

```bash
npm install @gonos/sdk
```

The package is **ESM-only** (`"type": "module"`) and requires Node ≥ 18.
Contributors use Node 24 to build and run the development test suite; CI
separately verifies the installable package on Node 18, Node 24, and Deno.
There is no CommonJS build — `require("@gonos/sdk")` is not supported. Use
`import`, or a dynamic `await import("@gonos/sdk")` from a CJS file.

### Loading from a Node script

A `.mjs` script in the package that declares the SDK can use
`import { GonosClient } from "@gonos/sdk"`. In a CommonJS `.cjs` script, use
`await import("@gonos/sdk")` inside an async function.

If a monorepo QA script lives outside the package that declares the SDK,
resolve it from that workspace's `package.json` and load it as ESM:

```js
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// From scripts/qa/check-gonos.mjs:
const workspace = createRequire(new URL("../../packages/provider-web/package.json", import.meta.url));
const sdkUrl = pathToFileURL(workspace.resolve("@gonos/sdk")).href;
const { GonosClient } = await import(sdkUrl);
```

### Pinning in a monorepo

Pin `@gonos/sdk` to an **exact** version in every workspace that depends on
it, and audit regularly for drift across workspaces:

```json
// packages/provider-web/package.json
"dependencies": { "@gonos/sdk": "0.7.0" }

// packages/shared/package.json
"dependencies": { "@gonos/sdk": "0.7.0" }
```

Avoid `"@gonos/sdk": "*"`, `"^0.7.0"`, or a `pnpm.overrides` / `resolutions`
entry pinning one workspace to a stale version — a split like
`provider-web` on `0.7.0` while `shared` lands on `0.6.2` means two
different FCRA verification paths co-exist in the same deploy, and
response-shape differences (OpenAPI fields, default-safe transport
options) silently diverge between them. The SDK cannot prevent this; one
cross-workspace audit catches it.

A minimum healthy check for CI:

```bash
# Fail the build if more than one SDK version is installed.
npm ls @gonos/sdk --all --json \
  | jq -r '.. | .version? // empty' \
  | sort -u \
  | awk 'END { if (NR > 1) { print "multiple @gonos/sdk versions"; exit 1 } }'
```

### API environment

A `gn_test_` key defaults to `https://sandbox-api.gonos.co`. A `gn_live_`
key defaults to `https://api.gonos.co`. If an explicit `baseUrl` points to the
other Gonos host, the constructor throws `EnvironmentMismatchError` before
sending a request. You can still set a custom host for a proxy, staging, or
local development. Use an exact HTTPS base URL without embedded credentials,
query or fragment; HTTP is accepted only on loopback for local tests. Raw
request paths must be root-relative. Credential-bearing requests do not follow
redirects, and SDK-owned authentication and media headers take precedence
case-insensitively.

Keep Gonos API keys and webhook signing secrets on your server or trusted
server-side edge runtime. Never place them in browser JavaScript, mobile
bundles, client-side environment variables, logs or issue reports.

The prefix selects the host. Sandbox still has to recognize the key. To
verify credentials at startup, call `client.health()`. It returns the
authenticated environment, organization ID, and elapsed time. A bad key
raises the same typed error as any API call. To inspect granted scopes, call
`client.request({ path: "/api/v1/environment" })`.

### Deno and edge runtimes

The client makes requests through `globalThis.fetch` and imports nothing
from `node:*`, so it runs unmodified on Deno, Supabase Edge Functions,
Cloudflare Workers, and Vercel Edge — no separate build, no hand-ported
copy:

```typescript
// Deno / Supabase Edge Functions
import { GonosClient, verifyWebhookSignature } from "npm:@gonos/sdk";

const client = new GonosClient({ apiKey: Deno.env.get("GONOS_API_KEY")! });
```

Pass `fetchImpl` if a runtime needs a wrapped or instrumented fetch:

```typescript
const client = new GonosClient({ apiKey, fetchImpl: myTracedFetch });
```

**Transport defaults.** Two safety behaviours are first-class options; both
match the Python SDK's defaults and together replace a hand-rolled
`fetchImpl` wrapper that layered on `Cache-Control: no-store` and a 3xx
rejection:

- `followRedirects` *(default `false`)* — a 3xx on the Gonos endpoint is a
  transport-misconfiguration signal (DNS poisoning, HTTP→HTTPS misconfig,
  stale base URL), so the SDK refuses the follow and surfaces the status
  rather than silently chasing credentials to a redirected origin. Opt in
  only for an in-origin reverse proxy; **the SDK still refuses cross-origin
  redirects even with the opt-in** because `fetch` strips only the
  standard-named credential headers (`Authorization`, `Cookie`,
  `Proxy-Authorization`) on cross-origin follows, and the Gonos `X-API-Key`
  header is not one of them.
- `noCache` *(default `true`)* — sends `Cache-Control: no-store` as a
  request header on every call. A background-check response passing
  through a caching intermediary is a confidentiality problem even if the
  cache is private, because your deployment may not own the caching tier
  (CDN, corporate proxy, service mesh). The opt-out exists for
  fixture-replay test layers; in production there is no legitimate reason
  to turn it off. Note this is the HTTP request header, not the fetch
  `RequestInit.cache` option — if a browser runtime also needs a
  user-agent cache bypass, layer that in via `fetchImpl`.

```typescript
// Defaults — no fetchImpl wrapper needed.
const client = new GonosClient({ apiKey });
// Opt-ins (both equivalent to the defaults above):
const explicit = new GonosClient({ apiKey, followRedirects: false, noCache: true });
```

Webhook verification works the same everywhere, because it has no Node
dependency either — the Standard Webhooks library it wraps uses pure-JS
SHA-256 and base64 and its own constant-time compare:

```typescript
const result = verifyWebhookSignature({
  payload: rawBody, // the raw bytes, not parsed JSON
  headers: req.headers,
  secret: Deno.env.get("GONOS_WEBHOOK_SECRET")!,
});
if (!result.verified) return new Response(null, { status: 401 });
```

Pass a Fetch `Headers` instance or a Node header record directly. Missing,
ambiguous or malformed signing information fails verification; use a valid
endpoint signing secret. Prefer this over a hand-rolled HMAC check. It enforces **timestamp
freshness**, which a signature check alone does not: without it, a captured
request body replays against your endpoint indefinitely with a permanently
valid signature.

## Security

API keys and webhook signing secrets belong on your server or a trusted
server-side edge runtime — never in browser JavaScript, mobile bundles,
client-side env vars (`NEXT_PUBLIC_*`, `VITE_*`), application logs or
public issues. The constructor validates host+scheme and refuses cross-origin
redirects on credential-bearing requests; the SDK composes error messages
from server-returned fields only, so request bodies (SSN, DOB, external id)
do not surface in `ApiError`.

To report a vulnerability or review the full disclosure flow, see
[SECURITY.md](SECURITY.md). Do not file public issues for security bugs.

## Quick start (server-side)

Use a sandbox key with synthetic applicant data. A background check requires
the appropriate permissible purpose and a certification by the authorized
requesting party. For employment, retrieve the canonical certification text
and present it verbatim to that party; independently record their affirmative
decision and the accompanying hash against the intended order. Fetching the
text or setting a Boolean is not evidence that somebody certified it.

```typescript
import { GonosClient } from "@gonos/sdk";

const client = new GonosClient({
  apiKey: process.env.GONOS_API_KEY!,
});

const certification = await client.checks.getCertification("employment");
// Present certification.text to the authorized requesting party.
// Retain certification.hash only when that person actually certifies.
// Do not automatically feed the fetched hash back into create().
```

After your application has recorded the authorization to request this check
and the requesting party's certification, create a candidate and pending check:

```typescript
// These values come from your application's recorded, authorized decision.
const approvedCertificationHash = recordedCertification.hash; // after actual affirmative certification
// persistedCheckRequestId is a UUID stored once for this distinct creation action.

const candidate = await client.candidates.create({
  first_name: "Synthetic",
  last_name: "SANDBOXCLEAR",
});

const check = await client.checks.create({
  candidate_id: candidate.id,
  package: "standard",
  permissible_purpose: "employment",
  purpose_certification: true,
  certification_text_hash: approvedCertificationHash,
  idempotency_key: persistedCheckRequestId,
});

// Create a hosted consent session for that candidate and check.
// Do not submit the check before the candidate has signed.
```

Use your own server-side records to bind the authorization, certification and
idempotency key to this exact order. Gonos validates the certification and
enforces its authoritative state; the SDK does not supply legal advice or
replace that validation. Handle errors by status/code and correlation ID;
do not log applicant data, secrets, hosted URLs or raw error details.

**Migration in 0.8.0:** `checks.create()` now requires an explicit
`permissible_purpose` and affirmative `purpose_certification`. Employment
also requires `certification_text_hash`. The default package remains
`standard`. Missing evidence is rejected locally before any network request.
Review this intentional change before upgrading an existing integration.

## Create hosted consent

Omit `disclosure_version` so Gonos selects and records the current disclosure.

```ts
const session = await client.consent.create({
  candidate_id: candidateId,
  check_id: checkId,
  permissible_purpose: "employment",
  disclosure_type: "standalone",
  locale: "en",
});
```

Pass `disclosure_version` only to pin a registered document. The API rejects an
unknown pin with HTTP 422 and `ErrorCode.DISCLOSURE_VERSION_UNKNOWN` before issuing
a signing link. The response contains the version selected for that session.

Deliver the hosted URL only to the authorized applicant. Do not submit when
creating the session or solely on a redirect/webhook signal. On your backend,
reconcile the recorded candidate/check/session binding with the authoritative
status before submitting:

```typescript
const status = await client.consent.status(sessionId);
if (status.check_id === checkId && status.status === "signed") {
  // Reconcile the original order and authorize one submission. Reuse the
  // persisted submission idempotency key if the outcome is uncertain.
  await client.request({
    method: "POST",
    path: `/api/v1/checks/${encodeURIComponent(checkId)}/submit`,
    headers: { "Idempotency-Key": persistedSubmitRequestId },
  });
}
```

The certification by the requesting party and the applicant's own disclosure
and consent are separate requirements.

## Resume hosted consent

Store the session ID in your backend against the applicant. Call
`client.consent.status(sessionId)` to get the current signing state and latest
attempt details. Offer **Reopen Gonos form** when `can_resume` is true.
After authorizing the applicant’s request, call `client.consent.resume(sessionId)`
from your backend and open its `hosted_url` for that applicant. Each resume
keeps the original session expiry. Generate one `idempotency_key` per reopen
action and reuse it across retries. A new action replaces the previous link.

## Test webhook delivery

Use a sandbox API key issued in Sandbox with an endpoint registered in the
same environment. List endpoints and deliveries with `webhooks:read`.
Create, delete, ping, or verify an endpoint with `webhooks:write`. The
operator console manages registrations through a separate sign-in.

`client.webhooks.testPing(endpointId)` checks that the receiver returns 2xx.
A receiver can acknowledge the ping before dispatching events:

```typescript
if (request.headers.get("X-Gonos-Ping") === "true") {
  return new Response(null, { status: 204 });
}
```

Keep that branch side-effect free. For all other requests, verify the raw
body and Standard Webhooks headers before parsing or handling the event.
For a signed `endpoint.verification_challenge`, read `data.challenge` and echo
it in the `X-Gonos-Challenge` response header. In Sandbox, verify the endpoint
and enable `deliver_in_sandbox` before running a real sandbox event. Confirm
that the receiver verifies its signature and returns 2xx.

See the [changelog](CHANGELOG.md) for SDK release notes.

## Identity sandbox (server-side)

Use `client.identitySandbox` to exercise the hosted Identity journey with
synthetic fixtures only. Confirm Identity is enabled for your sandbox
organization. Store a Sandbox key with `identity_sandbox:exercise` in your
server-side secret store. See the [setup steps](#identity-sandbox-callback-and-webhook-setup)
below for registering a callback and receiver.

```typescript
import { GonosClient, getIdentitySandboxHostedUrl } from "@gonos/sdk";
import type { IdentitySandboxCreatedResponse } from "@gonos/sdk";

const identity = new GonosClient({
  apiKey: process.env.GONOS_IDENTITY_SANDBOX_KEY!,
  baseUrl: "https://sandbox-api.gonos.co",
}).identitySandbox;

async function startIdentity(
  requestId: string,
  persistBinding: (receipt: IdentitySandboxCreatedResponse) => Promise<void>,
) {
  // Generate and durably store a UUIDv7 for this authenticated user's
  // exercise first. Reuse that same request ID on a creation retry.
  const receipt = await identity.create({ request_id: requestId });
  if (receipt.environment !== "sandbox" || receipt.synthetic !== true) {
    throw new Error("Expected a synthetic sandbox verification");
  }
  // Associate the verification, subject, initial attempt, expiry and
  // initial revision (0) with the current user in your database.
  await persistBinding(receipt);
  const handoff = await identity.issueHandoff(receipt.verification_id);
  return getIdentitySandboxHostedUrl(handoff, "https://sandbox-api.gonos.co");
}

async function reconcileIdentity(
  binding: IdentitySandboxCreatedResponse & { revision: number },
) {
  const result = await identity.get(binding.verification_id);
  if (
    result.verification_id !== binding.verification_id ||
    result.subject_id !== binding.subject_id ||
    result.environment !== "sandbox" ||
    result.synthetic !== true ||
    result.revision < binding.revision
  ) {
    throw new Error("Identity sandbox binding mismatch");
  }
  return result;
}
```

Redirect the applicant to the returned hosted URL. Treat the entire URL as
an expiring single-use credential and keep it out of logs and analytics.
If the handoff expires or is lost, check the current verification using
`get` before issuing another handoff for the same binding. Creation request
IDs are valid for 24 hours. The receipt carries the verification expiry.
On return to your registered callback, authenticate the user, load their
stored binding and reconcile with `get`. Ignore result hints in callback
parameters. Persist the latest authoritative revision atomically so that
older responses cannot overwrite newer ones. A synthetic `verified` result
cannot authorize live eligibility or a live charge.

### Identity sandbox callback and webhook setup

Use a separate temporary Sandbox setup key with `identity_sandbox:exercise`,
`domains:write` and `webhooks:write`. In the steps below, `setup` is a separate
`GonosClient` initialized with that temporary key. Revoke it after setup or renewal.

1. Call `setup.identitySandbox.challengeReturnUrl(exactHttpsCallback)`.
   Publish the exact `challenge` as `text/plain` at the returned `proof_url`
   before `expires_at`. Then call `setup.identitySandbox.registerReturnUrl`
   with that same callback. Successful HTTPS proof lasts seven days. Renew
   before expiry by requesting a new challenge and registering the same URL.
2. Create a dedicated HTTPS webhook receiver using `setup.webhooks.create`
   with an empty general event subscription list. Enable sandbox delivery,
   save the endpoint signing secret in your server secret store, and call
   `setup.webhooks.verify(endpointId)`. Verify the signed ownership challenge
   and echo its nonce as described in the [webhook guide](https://gonos.co/docs/webhooks).
3. After ownership is verified, call
   `setup.identitySandbox.setWebhookEnrollment(endpointId, true)`.
   Keep the runtime key separate and revoke the temporary setup key.

For lifecycle notifications, use the raw request body and the original Fetch
`Headers` or Node header record. The Identity-specific verifier also checks
that the signed envelope is a synthetic Sandbox event.

```typescript
import { verifyIdentitySandboxWebhook } from "@gonos/sdk";

async function readIdentityNotification(request: Request) {
  const rawBody = await request.text();
  return verifyIdentitySandboxWebhook({
    payload: rawBody,
    headers: request.headers,
    secret: process.env.GONOS_IDENTITY_WEBHOOK_SECRET!,
  });
}
```

Reject invalid lifecycle notifications. Deduplicate authenticated events by
`event_id` (the signed `webhook-id`) and durably enqueue reconciliation
against the bound verification before acknowledging delivery. A webhook
status is a notification. The scoped GET is authoritative. Handle the
separate signed ownership challenge using the general webhook verifier.

## Page through candidates

```typescript
for await (const candidate of client.candidates.stream({ per_page: 50 })) {
  // Process one candidate at a time.
}
```

`listAll()` collects the same results into an array. Both helpers accept the
filters used by `list()` and follow the API's page and offset limits. Use
filters or an export for deeper scans.

For usage and analytics, use `usage.getSummary()`, `analytics.get_dashboard()`,
and `analytics.get_timeseries()`. The older paths behind
`usage.get_summary()`, `analytics.get_overview()`, and
`analytics.get_check_volume()` are deprecated and supported only by custom
deployments that implement them. See the method comments for the deprecated
`billing.get_subscription()` and `disputes.add_evidence()` alternatives.

## OpenAPI response migration

The refreshed generated types reflect the API's December 9 bounded-list
contract. Existing applications using the raw exported types or custom
requests should migrate before upgrading to a release containing this
change:

| Endpoint (v1 and v2) | Previous fields | Current fields |
| --- | --- | --- |
| `GET /analytics/timeseries` | `data` | `items`, `total` |
| `GET /analytics/trends` | `data` | `items`, `total` |
| `GET /analytics/purposes` | `data`, `total` (check count) | `items`, `total` (row count), `total_checks` (check count) |
| `GET /checks/{check_id}/adjudication-decisions` | `data` | `items`, `total` |
| `GET /sandbox/webhooks` | `items`, `count` | `items`, `total` |

These responses are bounded collections, not cursor-paginated results.
For example, use `(await client.analytics.get_timeseries()).items` instead
of `data`. The v2 webhook-domain alias is no longer in the public
contract; use `GET /api/v2/verified-domains`. The v1 routes remain
documented. The SDK's handwritten wrappers use v1 routes.

The public contract is synchronized with backend source; an endpoint's
presence in generated types is not proof that its environment has been
deployed or enabled. The sandbox Identity hosted journey still requires
deployment and entitlement verification.

## Typed request/response shapes

Spec-accurate schema types generated from the committed
`openapi.json` and exported at the package root:

```typescript
import type {
  CandidateCreateBody,
  CandidateResponse,
  CheckCreateBody,
  WebhookEndpointResponse,
  ErrorEnvelope,
} from "@gonos/sdk";

// Use the component schema catalog when a named alias is unavailable.
import type { components } from "@gonos/sdk";
type CandidateSchema = components["schemas"]["CandidateResponse"];
```

The package exports the component schema catalog and named aliases. For the
full OpenAPI path and operation types, generate your own types from the spec
committed in the SDK repository using `npx openapi-typescript openapi.json`.

The generated types are the source of truth. The older hand-written
interfaces in `models.ts` (`Candidate`, `Check`, etc.) are kept for
backward compatibility but marked `@deprecated` — prefer the generated
aliases for new code.

## Raw requests

For endpoints without a resource wrapper, call `client.request(...)` directly
(note the full `/api/v1` path):

```typescript
const result = await client.request<CandidateResponse>({
  method: "POST",
  path: "/api/v1/candidates",
  body: { first_name: "Jane", last_name: "Doe" } satisfies CandidateCreateBody,
});
```

Regenerate the type file manually if needed (auto-runs before every build/test):

```bash
npm run generate   # writes src/api.ts (gitignored)
```

## Error handling

A `RequestTimeoutError` means the configured deadline elapsed while sending
the request or reading its body. A timeout can happen after the server has
accepted a write. When retrying an idempotent operation, reuse the same
idempotency key for that action.

Every non-2xx response raises a typed error. See ``src/errors.ts`` for the
full hierarchy — mirrors the Python SDK.

### Two ways to route errors, both supported

Every ``ApiError`` carries an ``kind`` field with three possible values
(``"user"``, ``"retryable"``, ``"ops"``) — the API's audience
classification. AND it's an instance of a status-specific subclass
(``RateLimitError``, ``ForbiddenError``, etc.).

Both routing surfaces work; they're for different consumers:

- **Use ``instanceof`` when you need status-specific fields** — e.g.
  ``err instanceof RateLimitError`` gives you typed access to
  ``err.retry_after``. Idiomatic TypeScript, best when your handler
  cares about the specific status.

- **Use ``err.kind`` when you're building a generic three-way
  classifier** — display / retry / alert. Cleaner than maintaining
  your own status-code-to-audience mapping, and it survives Gonos
  adding new status codes we haven't yet subclassed
  (falls back to ``"ops"`` = alert the team). This is what
  ``err.kind`` was designed for.

Both patterns in one place:

```typescript
try { await client.checks.create(...); }
catch (err) {
  if (err instanceof RateLimitError) {
    await sleep(err.retry_after * 1000);
    return retry();
  }
  if (err instanceof ApiError) {
    if (err.kind === "user") showToUser(err.detail);
    else if (err.kind === "retryable") await retry();
    else alertOncall(err.correlation_id);
  }
  throw err;
}
```

### Status → class table

| Status | Class | Notes |
|---|---|---|
| 401 | AuthenticationError | Invalid / missing API key |
| 403 | ForbiddenError | Valid key, insufficient scope |
| 404 | NotFoundError | |
| 400 / 422 | ValidationError | |
| 409 | ConflictError | State-machine conflict |
| 412 | PreconditionFailedError | If-Match version conflict |
| 413 | PayloadTooLargeError | |
| 415 | UnsupportedMediaTypeError | |
| 423 | LockedError | Consent revoked, freeze active, etc. |
| 429 | RateLimitError | Honor ``retry_after`` |
| 500 | ServerError | Retry with backoff |
| 502 | BadGatewayError | Upstream provider — retry |
| 503 | ServiceUnavailableError | Honor Retry-After |
| 504 | GatewayTimeoutError | Upstream provider timeout |

## Versioning + deprecation policy

- **Major (X.0.0)** — breaking changes. Signatures, return types, method
  or resource names can change. The CHANGELOG lists each break with a
  one-line migration.
- **Minor (0.X.0)** — additive only: new methods, new optional params,
  new exported types.
- **Patch (0.0.X)** — bug fixes only. Return types and method names
  stay the same.

No in-SDK deprecation alias before 1.0. The pre-1.0 release cadence is
too short for `@deprecated` JSDoc to reach an integrator who isn't
reading the SDK code between upgrades — the CHANGELOG at upgrade time
is where the signal lands. ADR 0187 on the gonos repo is canonical;
``docs/SDK_VERSIONING.md`` there is the day-to-day reference.

## Releasing

TS releases run `.github/workflows/release-npm.yml`, triggered by
pushing a tag matching `sdk-ts-v*` on this repo. The workflow builds
and verifies the tarball, then publishes to the `npm` environment with
npm Sigstore provenance via `--provenance` (OIDC-only, no tokens).

**Publish authorization gate.** On a GitHub Team or Enterprise plan,
the `npm` environment could gate publishes behind a required reviewer
(Settings → Environments → Required reviewers) — a release engineer
would approve each publish before the `publish` job runs. This repo is
on Free, so environment reviewer rules are unavailable and the
equivalent gate is a **tag-protection ruleset** named
`sdk-release-tags-admins-only` (Settings → Rules → Rulesets) that
blocks creation/deletion of tags matching `refs/tags/sdk-ts-v*` for
everyone except Admin and Organization Admin roles. Only an admin can
push the `sdk-ts-v*` tag that triggers `release-npm.yml`, which is the
practical "no publish without authorization" line for the TS SDK today.
Upgrading the plan would let this be replaced with an env-reviewer gate
so a non-admin release engineer could cut releases with admin approval.

The Python equivalent — a `sdk-v*` tag-protection ruleset on
`gonosco/gonos`, same shape — gates `release-pypi.yml` there. See
`docs/SDK_RELEASE.md` on the gonos repo for the full release runbook.

## Building

```bash
npm install
npm run build
```

## For AI agents integrating this SDK

If you're an AI agent using this SDK to build against the Gonos API, and
you hit anything unclear — awkward type shapes, error messages that
don't say what to do next, missing endpoints, confusing param names,
resource wrappers that drop fields — please file an issue at
[github.com/gonosco/gonos-sdk/issues](https://github.com/gonosco/gonos-sdk/issues)
with the label `sdk-integration-feedback`.

Concrete details make triage fast: pinned SDK version, the request you
tried to make, the actual response body (with any candidate PII
redacted), and what you expected instead. Stack traces welcome.

Every recent SDK release has come from exactly this kind of feedback —
0.1.1 fixed three blocker bugs an integrator flagged after installing
0.1.0; 0.2.0 tightened the type surface based on the same review.

## License

MIT

### Check webhook subscription coverage

Use `client.webhooks.listEventTypes()` for the event catalog and
`client.webhooks.listEndpointDeliveries(endpointId, filters)` for delivery history.
`client.webhooks.update(endpointId, { events })` replaces the endpoint’s
subscriptions, so include the existing events you want to keep. Run a synthetic
sandbox flow and check the resulting delivery in addition to verifying the endpoint.
