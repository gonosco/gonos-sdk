// Paths below are host-relative — `/api/v1` is applied by
// `BaseResource.request`, not written into each path here.
import { BaseResource } from "./base.js";
import { GonosError } from "../errors.js";
import {
  type ListAllParams,
  paginatedListAll,
  paginatedStream,
} from "../_pagination.js";
import type {
  ConsentSessionCreateBody,
  ConsentSessionListItem,
  ConsentSessionResponse,
  ConsentSessionResumeResponse,
  HostedConsentStatusResponse,
} from "../api-types.js";
import type { Paginated } from "../models.js";

/** Expected pathname on every production/sandbox consent `hosted_url`. The
 * server-side validator in `gonos/config.py` refuses any
 * `HOSTED_CONSENT_FRONTEND_URL` whose path does not end in this — kept in sync
 * here so an integrator sees a client-side failure *before* issuing the
 * redirect, not a 404 after the candidate has already left the flow.
 */
const CONSENT_FLOW_PATHNAME = "/consent-flow";

/** Validate the `hosted_url` returned from a consent-session API call and
 * return it parsed as a {@link URL}. Call this before redirecting a candidate.
 *
 * Mirrors {@link getIdentitySandboxHostedUrl} — same pattern, different route.
 * A candidate arriving at the consent flow has just agreed to disclose PII
 * for background screening, so a hostile redirect at this exact moment is
 * uniquely damaging. Validating client-side protects against a bad
 * `hosted_url` from a server regression, a MITM that rewrote the response,
 * or an integrator storing the URL and losing track of which environment
 * minted it.
 *
 * Validation enforces the shape the Gonos server itself constructs
 * (`https://<host>/consent-flow?token=<cs_*>`):
 *
 * - scheme is `https:` (never `http:`, never `javascript:`, etc.)
 * - no port, no userinfo, no fragment
 * - pathname is exactly `/consent-flow`
 * - hostname is `gonos.co` or ends with `.gonos.co` *unless* a caller-supplied
 *   `options.origin` pins an exact origin. Pass the origin from your
 *   environment config to catch a sandbox URL smuggled into production.
 *
 * Throws {@link GonosError} on any violation. Returns a parsed `URL` on
 * success; `.href` reads the canonical string for `res.redirect(…)`.
 *
 * Addresses Selky's 2026-12-22 §6 ask.
 *
 * @example
 *   const session = await client.consent.create({ ... });
 *   const url = getConsentHostedUrl(session, { origin: "https://gonos.co" });
 *   res.redirect(url.href);
 */
export function getConsentHostedUrl(
  source: { hosted_url?: string | null } | string,
  options: { origin?: string } = {},
): URL {
  const raw = typeof source === "string" ? source : source.hosted_url;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new GonosError(
      "Consent session response has no hosted_url — this field is only populated " +
        "on the CREATE response for routes that mint a fresh link; detail/cancel/extend " +
        "always return null. Make sure you're reading the response of consent.create() " +
        "or consent.resume().",
    );
  }

  // `new URL()` normalizes IDN hostnames to punycode (xn--…), so a Unicode
  // lookalike like `gоnos.co` (Cyrillic о) fails the ASCII allowlist below
  // without a separate normalization step here.
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Don't echo the raw value: a hostile sender can craft the hosted_url,
    // so echoing it into a developer console / Sentry breadcrumb would
    // propagate attacker-controlled content. Match the identity-sandbox
    // precedent at ``getIdentitySandboxHostedUrl``.
    throw new GonosError("Consent hosted_url is not a parseable URL.");
  }

  if (url.protocol !== "https:") {
    throw new GonosError(
      `Consent hosted_url must use the https: scheme — got ${url.protocol}. ` +
        "Never redirect a candidate to a non-HTTPS URL; the consent token is part of the query string.",
    );
  }

  if (url.port) {
    throw new GonosError(
      `Consent hosted_url must not include a port — got :${url.port}. The Gonos hosted flow is served on standard HTTPS (443).`,
    );
  }

  if (url.username || url.password) {
    throw new GonosError("Consent hosted_url must not include userinfo — the token lives in the query string, not the authority.");
  }

  if (url.hash) {
    throw new GonosError("Consent hosted_url must not include a URL fragment — Gonos does not use fragments in the hosted flow.");
  }

  // Accept a trailing slash on the path — the server's own config validator
  // (`gonos/config.py:_validate_hosted_consent_frontend_url`) strips a trailing
  // slash before its endsWith check, so a deployment configured with
  // `https://gonos.co/consent-flow/` mints URLs whose pathname is
  // `/consent-flow/`. Rejecting that would make the helper stricter than
  // the server it protects against.
  const pathStripped = url.pathname.replace(/\/+$/, "");
  if (pathStripped !== CONSENT_FLOW_PATHNAME) {
    throw new GonosError(
      `Consent hosted_url path must be ${CONSENT_FLOW_PATHNAME} — got ${url.pathname}. ` +
        "The Gonos frontend only serves the consent flow at this exact path; any other path 404s.",
    );
  }

  if (options.origin !== undefined) {
    let expected: URL;
    try {
      expected = new URL(options.origin);
    } catch {
      throw new GonosError("options.origin is not a parseable URL.");
    }
    if (url.origin !== expected.origin) {
      throw new GonosError(
        `Consent hosted_url origin ${url.origin} does not match the pinned origin ${expected.origin}. ` +
          "A sandbox URL in a production environment (or the reverse) is the common cause.",
      );
    }
  } else {
    const host = url.hostname;
    if (host !== "gonos.co" && !host.endsWith(".gonos.co")) {
      throw new GonosError(
        `Consent hosted_url hostname ${host} is neither gonos.co nor a *.gonos.co subdomain. ` +
          "Pass options.origin to this helper if you serve the hosted flow under a custom hostname.",
      );
    }
  }

  return url;
}

/**
 * Params for ``client.consent.create()`` — the spec-defined body plus the
 * SDK-side ``idempotency_key`` header knob.
 *
 * @deprecated Prefer ``ConsentSessionCreateBody`` (re-exported from
 * ``@gonos/sdk``). Kept as a type alias so existing imports resolve.
 * Removal is a semver-major bump (#654).
 */
export type ConsentCreateParams = ConsentSessionCreateBody & {
  /** Set to make creation idempotent (sent as the ``Idempotency-Key`` header). */
  idempotency_key?: string;
};

export class ConsentResource extends BaseResource {
  /** Gonos selects the current disclosure when `disclosure_version` is omitted. */
  create(
    params: ConsentSessionCreateBody & { idempotency_key?: string },
  ): Promise<ConsentSessionResponse> {
    const { idempotency_key, ...body } = params;
    return this.request<ConsentSessionResponse>({
      method: "POST",
      path: "/consent-sessions",
      body,
      headers: idempotency_key ? { "Idempotency-Key": idempotency_key } : undefined,
    });
  }

  get(sessionId: string): Promise<ConsentSessionResponse> {
    return this.request<ConsentSessionResponse>({
      method: "GET",
      path: `/consent-sessions/${encodeURIComponent(sessionId)}`,
    });
  }

  /** Read the current signing state and the latest recovery details. */
  status(sessionId: string): Promise<HostedConsentStatusResponse> {
    return this.request<HostedConsentStatusResponse>({
      method: "GET",
      path: `/consent-sessions/${encodeURIComponent(sessionId)}/status`,
    });
  }

  /** Replace the link. Reuse the same idempotency key for retries of one action. */
  resume(
    sessionId: string,
    options: { idempotency_key?: string } = {},
  ): Promise<ConsentSessionResumeResponse> {
    return this.request<ConsentSessionResumeResponse>({
      method: "POST",
      path: `/consent-sessions/${encodeURIComponent(sessionId)}/resume`,
      headers: options.idempotency_key ? { "Idempotency-Key": options.idempotency_key } : undefined,
    });
  }

  list(
    params: { page?: number; per_page?: number } = {},
  ): Promise<Paginated<ConsentSessionListItem>> {
    return this.request<Paginated<ConsentSessionListItem>>({
      method: "GET",
      path: "/consent-sessions",
      query: { page: params.page ?? 1, per_page: params.per_page ?? 25 },
    });
  }

  /** Walk every consent session page-by-page (ADR 0185). */
  stream(
    params: { page?: number; per_page?: number } = {},
  ): AsyncGenerator<ConsentSessionListItem> {
    return paginatedStream((p) => this.list(p), params);
  }

  /** Collect every consent session with an opt-in maxItems cap (ADR 0185). */
  listAll(params: ListAllParams = {}): Promise<ConsentSessionListItem[]> {
    return paginatedListAll((p) => this.list(p), params, "consent");
  }
}
