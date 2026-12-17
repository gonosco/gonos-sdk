/**
 * Gonos API client.
 *
 * Fetch-based client exposing typed resource namespaces (`client.candidates`,
 * `client.checks`, …) that mirror the Python SDK. The low-level `request()`
 * method remains available for endpoints not yet covered by a resource.
 */

import type { EnvironmentResponse } from "./api-types.js";
import {
  ApiError,
  GonosError,
  EnvironmentMismatchError,
  type FieldError,
  RateLimitError,
  RequestTimeoutError,
  STATUS_TO_ERROR,
} from "./errors.js";
import { AdverseActionsResource } from "./resources/adverse_actions.js";
import { AnalyticsResource } from "./resources/analytics.js";
import { BillingResource } from "./resources/billing.js";
import { CandidatesResource } from "./resources/candidates.js";
import { ChecksResource } from "./resources/checks.js";
import { ConsentResource } from "./resources/consent.js";
import { DisputesResource } from "./resources/disputes.js";
import { IdentitySandboxResource } from "./resources/identity-sandbox.js";
import { ExportsResource } from "./resources/exports.js";
import { ReportsResource } from "./resources/reports.js";
import { UsageResource } from "./resources/usage.js";
import { WebhooksResource } from "./resources/webhooks.js";

const LIVE_BASE_URL = "https://api.gonos.co";
const SANDBOX_BASE_URL = "https://sandbox-api.gonos.co";

export interface GonosHealthResponse {
  ok: true;
  environment: EnvironmentResponse["mode"];
  organization_id: EnvironmentResponse["organization"]["id"];
  latency_ms: number;
}

export interface GonosClientOptions {
  apiKey: string;
  /** Defaults to the Gonos host matching the API key prefix. */
  baseUrl?: string;
  /** Deadline for the request and response body in milliseconds. Default 30s. */
  timeoutMs?: number;
  /** Custom fetch implementation. Default: globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Whether to follow HTTP redirects on API calls. Default ``false`` — a
   * redirect on an API call to the Gonos endpoint is a sign something is
   * wrong (DNS poisoning, stale base URL, HTTP→HTTPS misconfig) and the
   * caller should see the 3xx rather than a silent follow. Exposed so a
   * caller with an unusual proxy can opt in deliberately.
   *
   * **Same-origin only.** Even with ``followRedirects: true`` the SDK
   * refuses a cross-origin redirect: ``fetch`` strips ``Authorization``
   * and ``Cookie`` on cross-origin redirects but **not** ``X-API-Key``
   * (the Gonos credential), so a silent follow would exfiltrate the key
   * to the redirected origin. Cross-origin 3xx responses surface the
   * status through the normal ``ApiError`` path. The opt-in is for
   * an in-origin reverse proxy that emits a 3xx on its own routing
   * table — not for a traffic-redirector pointing elsewhere.
   */
  followRedirects?: boolean;
  /**
   * Whether to send ``Cache-Control: no-store`` on every request. Default
   * ``true``. A background-check response passing through a caching
   * intermediary is a confidentiality problem even if the cache is
   * private, because the integrator's deployment may not own the caching
   * tier (CDN, corporate proxy, service mesh). The opt-out exists for
   * fixture-replay test layers; in production there is no legitimate
   * reason to turn it off.
   */
  noCache?: boolean;
}

interface RequestOptions {
  method?: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * Parse the ``Retry-After`` header per RFC 7231. Two accepted formats:
 *
 * - ``<delta-seconds>`` — an integer. Return it directly.
 * - ``<HTTP-date>`` — e.g. ``Wed, 21 Oct 2025 07:28:00 GMT``. Return the
 *   difference from now, clamped to non-negative.
 *
 * Returns 60 (a conservative default) when the header is absent OR when
 * parsing fails. ``parseInt("Wed, 21 Oct...", 10)`` on the HTTP-date path
 * previously returned ``NaN``, which callers checking
 * ``if (err.retry_after > 0)`` would coerce to ``false`` — meaning no
 * back-off, meaning API bans. This helper is the fix.
 */
function parseRetryAfter(header: string | null): number {
  if (!header) return 60;
  const asSeconds = parseInt(header, 10);
  if (!isNaN(asSeconds) && String(asSeconds) === header.trim()) {
    return asSeconds;
  }
  const asDate = Date.parse(header);
  if (!isNaN(asDate)) {
    return Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
  }
  return 60;
}

/** Validate before constructing a credential-bearing request. Never echo raw URLs. */
function parseBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GonosError("Gonos baseUrl must be an absolute HTTPS URL.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username || url.password || url.search || url.hash ||
    raw.includes("?") || raw.includes("#") || /[\\\s]/.test(raw) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw new GonosError("Gonos baseUrl must use HTTPS without credentials, query or fragment; HTTP is allowed only for loopback development.");
  }
  return url;
}

function requestUrl(baseUrl: string, path: string): URL {
  // Only root-relative resource paths are valid. Dot segments (including their
  // percent-encoded forms) could escape a configured proxy's deployment prefix.
  if (
    typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") ||
    /[\\\u0000-\u0020\u007f#]/.test(path) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?=\/|$|\?)/i.test(path.split("?")[0]!)
  ) {
    throw new GonosError("Gonos request path must be a root-relative resource path without ambiguous segments.");
  }
  const url = new URL(baseUrl + path);
  if (url.origin !== new URL(baseUrl).origin) {
    throw new GonosError("Gonos request destination does not match the configured API origin.");
  }
  return url;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export class GonosClient {
  readonly #apiKey: string;
  /**
   * Whether the configured API key is a sandbox (``gn_test_``) key.
   * Read by resources that offer sandbox-only ergonomics (e.g.
   * ``checks.create({disposition})``) so they can fail-fast when a live
   * key is used with a sandbox-only feature. Public getter surface for
   * consumer code that wants the same signal without inspecting the raw key.
   */
  readonly isSandboxKey: boolean;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly followRedirects: boolean;
  private readonly noCache: boolean;

  // Resource namespaces (mirror the Python SDK).
  readonly candidates: CandidatesResource;
  readonly checks: ChecksResource;
  readonly consent: ConsentResource;
  readonly reports: ReportsResource;
  readonly adverse_actions: AdverseActionsResource;
  readonly webhooks: WebhooksResource;
  readonly disputes: DisputesResource;
  readonly billing: BillingResource;
  readonly analytics: AnalyticsResource;
  readonly exports: ExportsResource;
  readonly usage: UsageResource;
  readonly identitySandbox: IdentitySandboxResource;

  constructor(opts: GonosClientOptions) {
    if (typeof opts.apiKey !== "string" || !/^[\x21-\x7e]+$/.test(opts.apiKey)) {
      throw new GonosError("GonosClient requires a non-empty apiKey without whitespace or control characters");
    }
    this.#apiKey = opts.apiKey;
    // #733 (0.1.1): the ``gn_test_`` prefix identifies a sandbox key.
    // Exposed to resources so ``checks.create({disposition})`` can
    // fail-fast SDK-side rather than round-trip a 403 from the server.
    this.isSandboxKey = opts.apiKey.startsWith("gn_test_");
    const canonicalUrl = this.isSandboxKey ? SANDBOX_BASE_URL : LIVE_BASE_URL;
    const configuredUrl = parseBaseUrl(opts.baseUrl ?? canonicalUrl);
    if (this.isSandboxKey || opts.apiKey.startsWith("gn_live_")) {
      const otherGonosHost = new URL(this.isSandboxKey ? LIVE_BASE_URL : SANDBOX_BASE_URL).hostname;
      if (configuredUrl.hostname.replace(/\.$/, "") === otherGonosHost) {
        throw new EnvironmentMismatchError(
          this.isSandboxKey ? "gn_test_" : "gn_live_",
          configuredUrl.origin,
          canonicalUrl,
        );
      }
    }
    // Keep an intentional proxy prefix while normalizing the authority.
    this.baseUrl = configuredUrl.href.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    // Selky item H: default-safe both ways. ``followRedirects`` stays off
    // because a 3xx from the Gonos endpoint is a transport misconfiguration
    // signal the caller should see; ``noCache`` stays on because a cached
    // background-check response at any intermediary is a confidentiality
    // leak the integrator may not own the cache tier to remediate.
    this.followRedirects = opts.followRedirects ?? false;
    this.noCache = opts.noCache ?? true;

    this.candidates = new CandidatesResource(this);
    this.checks = new ChecksResource(this);
    this.consent = new ConsentResource(this);
    this.reports = new ReportsResource(this);
    this.adverse_actions = new AdverseActionsResource(this);
    this.webhooks = new WebhooksResource(this);
    this.disputes = new DisputesResource(this);
    this.billing = new BillingResource(this);
    this.analytics = new AnalyticsResource(this);
    this.exports = new ExportsResource(this);
    this.usage = new UsageResource(this);
    this.identitySandbox = new IdentitySandboxResource(this);
  }

  /** Verify that the API accepts this key and identify its organization. */
  async health(): Promise<GonosHealthResponse> {
    const started = performance.now();
    const environment = await this.request<EnvironmentResponse>({ path: "/api/v1/environment" });
    return {
      ok: true,
      environment: environment.mode,
      organization_id: environment.organization.id,
      latency_ms: Math.round(performance.now() - started),
    };
  }

  async request<T = unknown>(opts: RequestOptions): Promise<T> {
    const url = requestUrl(this.baseUrl, opts.path);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new RequestTimeoutError(this.timeoutMs));
        controller.abort();
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([this.sendRequest<T>(url, opts, controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendRequest<T>(url: URL, opts: RequestOptions, signal: AbortSignal): Promise<T> {
    // Fetch normalizes header names case-insensitively. Set managed values
    // after normalization so callers cannot introduce duplicate credentials
    // — or weaken the confidentiality posture by resetting Cache-Control.
    const headers = new Headers(opts.headers);
    headers.delete("Host");
    headers.set("X-API-Key", this.#apiKey);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json");
    if (this.noCache) {
      headers.set("Cache-Control", "no-store");
    }
    const method = opts.method ?? "GET";
    const requestBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const origin = url.origin;
    // Same-origin-only redirect follow when ``followRedirects: true``.
    // Fetch's ``redirect: "follow"`` would silently chase cross-origin 3xx
    // and forward ``X-API-Key`` to the redirected destination — undici
    // strips only the three standard-named credential headers. Instead,
    // use ``"manual"`` on the opt-in path and enforce same-origin here
    // before the SDK repeats the request.
    let currentUrl = url.toString();
    let resp: Response;
    const maxHops = 5;
    for (let hop = 0; ; hop++) {
      resp = await this.fetchImpl(currentUrl, {
        method,
        headers,
        redirect: this.followRedirects ? "manual" : "error",
        body: requestBody,
        signal,
      });
      if (!this.followRedirects || resp.status < 300 || resp.status >= 400) {
        break;
      }
      if (hop >= maxHops) {
        throw new GonosError("Gonos API exceeded the maximum redirect depth (5).");
      }
      const location = resp.headers.get("Location");
      if (!location) {
        // 3xx without a Location — treat as a terminal response and let
        // the normal error path surface the status.
        break;
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new GonosError("Gonos API returned a redirect with an unparseable Location.");
      }
      if (nextUrl.origin !== origin) {
        // Refuse: the next hop is a different origin and the SDK's
        // ``X-API-Key`` is not a standard-named credential header, so
        // fetch would forward it on a ``redirect: "follow"`` — a silent
        // credential leak. Surface the 3xx with an explicit error.
        throw new GonosError(
          `Gonos API returned a cross-origin redirect which the SDK refuses to follow (${resp.status} from ${origin} to ${nextUrl.origin}).`,
        );
      }
      currentUrl = nextUrl.toString();
    }

    if (resp.status === 204) {
      return {} as T;
    }

    let body: unknown = {};
    try {
      body = await resp.json();
    } catch {
      // body wasn't JSON; surface status only
    }

    if (resp.ok) {
      return body as T;
    }

    const data = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
    const ErrorCls = STATUS_TO_ERROR[resp.status] ?? ApiError;
    const errOpts = {
      status_code: resp.status,
      error: optionalString(data.error) ?? "unknown",
      detail: optionalString(data.detail),
      error_code: optionalString(data.error_code),
      correlation_id: optionalString(data.correlation_id) ?? resp.headers.get("X-Correlation-ID"),
      // Passed through raw; ApiError narrows it, defaulting anything it does
      // not recognize to "ops" so an unknown kind can never become displayable.
      kind: optionalString(data.kind),
      // #733 (0.1.1): preserve per-field validation errors and the
      // one-line fix suggestion the API surfaces on 422s. 0.1.0 dropped
      // both; callers that wanted "which field failed" had to regex
      // ``detail`` or fall back to the low-level ``client.request``.
      field_errors: Array.isArray(data.errors) ? (data.errors as FieldError[]) : null,
      fix_suggestion: optionalString(data.fix_suggestion),
    };
    if (ErrorCls === RateLimitError) {
      throw new RateLimitError({
        ...errOpts,
        retry_after: parseRetryAfter(resp.headers.get("Retry-After")),
      });
    }
    throw new ErrorCls(errOpts);
  }
}
