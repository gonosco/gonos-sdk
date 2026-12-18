# Security Policy

## Reporting a vulnerability

Email **security@gonos.co**. We will acknowledge within 1 business day
and respond with a remediation plan within 5 business days. Please do
not file public GitHub issues for security bugs.

## Supported versions

Pre-1.0: only the latest minor is supported. Pin exactly (`"@gonos/sdk":
"0.8.0"`) and upgrade on release; see the monorepo pinning guidance in
the README.

## Handling credentials

Gonos API keys (`gn_live_*` / `gn_test_*`) and webhook signing secrets
belong on your server or a trusted server-side edge runtime. They must
never appear in:

- Browser JavaScript, mobile app bundles, or any client-shipped artifact
- Client-side environment variables (`NEXT_PUBLIC_*`, `VITE_*`, etc.)
- Application logs, error-reporting tools, or crash dumps
- Public GitHub issues, pull-request bodies, chat transcripts, or
  screenshots

If a key is exposed by any of the above, rotate it immediately from the
Gonos dashboard.

## Reporting via public issues

When opening an [SDK integration-feedback
issue](.github/ISSUE_TEMPLATE/sdk-integration-feedback.yml), redact:

- API keys and webhook signing secrets (any `gn_live_*`, `gn_test_*`,
  or `whsec_*` value)
- Candidate PII — first name, last name, email, SSN, DOB, address,
  phone number, government-ID numbers
- Internal URLs that embed credentials or tenant identifiers

Paste raw server responses only after confirming the above.
