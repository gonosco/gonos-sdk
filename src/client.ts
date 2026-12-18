/**
 * Gonos API client.
 *
 * Fetch-based client exposing typed resource namespaces (`client.candidates`,
 * `client.checks`, …) that mirror the Python SDK. The low-level `request()`
 * method remains available for endpoints not yet covered by a resource.
 */

import type { EnvironmentResponse } from "./api-types.js";
import {
  AmbiguousOutcomeError,
  ApiError,
  GonosError,
  EnvironmentMismatchError,
  type FieldError,
  RateLimitError,
  RequestTimeoutError,
  STATUS_TO_ERROR,
} from "./errors.js";
import {
  DEFAULT_RETRY_POLICY,
  type RetryPolicy,
  UNCONDITIONAL_RETRY_METHODS,
  computeBackoffMs,
  parseRetryAfterMs,
  shouldRetryResponse,
  shouldRetryWrite,
  sleep,
  wouldExceedElapsed,
} from "./_retry.js";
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
  /**
   * Bounded retry policy for transient failures (ADR 0184). Defaults
   * to ``DEFAULT_RETRY_POLICY`` (maxRetries=3, baseBackoffMs=500,
   * maxElapsedMs=30_000).
   *
   * The SDK auto-retries ``GET``/``HEAD``/``OPTIONS`` on retriable
   * statuses (408, 425, 429, 500, 502, 503, 504) and on transport
   * errors. Writes retry only when the operation is in the vendored
   * ``IDEMPOTENT_OPS`` set AND the caller supplied an
   * ``Idempotency-Key`` header; a transport error on a non-retry-safe
   * write raises ``AmbiguousOutcomeError`` so the integrator knows to
   * check state before retrying. Full-jitter backoff honours
   * ``Retry-After``.
   *
   * Pass ``{ maxRetries: 0, ... }`` to opt out.
   */
  retryPolicy?: RetryPolicy;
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
  private readonly retryPolicy: RetryPolicy;

  // Resource namespaces. Each has a Python-SDK counterpart under the same
  // name modulo case — the TS SDK uses camelCase for multi-word namespaces
  // (``adverseActions``, ``identitySandbox``) and Python uses snake_case
  // (``adverse_actions``, ``identity_sandbox``). See ADR 0187.
  readonly candidates: CandidatesResource;
  readonly checks: ChecksResource;
  readonly consent: ConsentResource;
  readonly reports: ReportsResource;
  readonly adverseActions: AdverseActionsResource;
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
    this.retryPolicy = opts.retryPolicy ?? DEFAULT_RETRY_POLICY;

    this.candidates = new CandidatesResource(this);
    this.checks = new ChecksResource(this);
    this.consent = new ConsentResource(this);
    this.reports = new ReportsResource(this);
    this.adverseActions = new AdverseActionsResource(this);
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
    const method = (opts.method ?? "GET").toUpperCase();
    const resolvedPath = opts.path; // already absolute "/api/vN/..."
    const policy = this.retryPolicy;

    let elapsedMs = 0;
    for (let attempt = 0; ; attempt++) {
      // Per-attempt deadline covers BOTH the fetch AND the body parse
      // — a hung ``resp.json()`` on a stalled transport must trip the
      // timeout, not wait forever.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RequestTimeoutError(this.timeoutMs));
          controller.abort();
        }, this.timeoutMs);
      });

      let response: Response | undefined;
      let transportError: unknown;
      try {
        response = await Promise.race([
          this.fetchWithRedirects(resolvedPath, opts, controller.signal),
          deadline,
        ]);
      } catch (err) {
        transportError = err;
      }

      if (transportError !== undefined) {
        clearTimeout(timer);
        const isTransportError =
          transportError instanceof TypeError ||
          transportError instanceof RequestTimeoutError ||
          (transportError instanceof Error &&
            (transportError.name === "AbortError" ||
              transportError.name === "TimeoutError"));
        const isGonosRouting =
          transportError instanceof GonosError &&
          !(transportError instanceof RequestTimeoutError);
        if (isGonosRouting) {
          // Base-URL validation, cross-origin redirect refusal — the
          // request never reached a safe retry boundary. Propagate as-is.
          throw transportError;
        }
        if (!isTransportError) {
          throw transportError;
        }
        const retrySafe =
          UNCONDITIONAL_RETRY_METHODS.has(method) ||
          shouldRetryWrite(method, resolvedPath, opts.headers ?? null);
        if (retrySafe && attempt < policy.maxRetries) {
          const backoffMs = computeBackoffMs(attempt, policy.baseBackoffMs, null);
          if (!wouldExceedElapsed(elapsedMs, backoffMs, policy.maxElapsedMs)) {
            await sleep(backoffMs);
            elapsedMs += backoffMs;
            continue;
          }
        }
        // Non-retry-safe write, or budget exhausted: ambiguous.
        // GETs re-raise the original transport error (no server state
        // to be ambiguous about); writes wrap in AmbiguousOutcomeError.
        if (UNCONDITIONAL_RETRY_METHODS.has(method)) {
          throw transportError;
        }
        throw new AmbiguousOutcomeError(
          `${method} ${resolvedPath}`,
          transportError,
        );
      }

      const resp = response!;
      if (
        attempt < policy.maxRetries &&
        shouldRetryResponse(
          method,
          resolvedPath,
          opts.headers ?? null,
          resp.status,
        )
      ) {
        const retryAfterMs = parseRetryAfterMs(
          resp.headers.get("Retry-After"),
        );
        const backoffMs = computeBackoffMs(
          attempt,
          policy.baseBackoffMs,
          retryAfterMs,
        );
        if (!wouldExceedElapsed(elapsedMs, backoffMs, policy.maxElapsedMs)) {
          clearTimeout(timer);
          // Drain the body so the connection can be reused (fetch
          // leaks sockets if a non-consumed Response is discarded).
          try {
            await resp.arrayBuffer();
          } catch {
            // body already drained / stream closed — fine, we reissue
          }
          await sleep(backoffMs);
          elapsedMs += backoffMs;
          continue;
        }
      }
      // Terminal attempt: parse the body under the same deadline so a
      // stalled ``json()`` still trips the per-attempt timeout.
      try {
        return await Promise.race([this.parseResponse<T>(resp), deadline]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private async fetchWithRedirects(
    path: string,
    opts: RequestOptions,
    signal: AbortSignal,
  ): Promise<Response> {
    const url = requestUrl(this.baseUrl, path);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    const headers = new Headers(opts.headers);
    headers.delete("Host");
    headers.set("X-API-Key", this.#apiKey);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json");
    if (this.noCache) {
      headers.set("Cache-Control", "no-store");
    }
    const method = opts.method ?? "GET";
    const requestBody =
      opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const origin = url.origin;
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
        break;
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new GonosError(
          "Gonos API returned a redirect with an unparseable Location.",
        );
      }
      if (nextUrl.origin !== origin) {
        throw new GonosError(
          `Gonos API returned a cross-origin redirect which the SDK refuses to follow (${resp.status} from ${origin} to ${nextUrl.origin}).`,
        );
      }
      currentUrl = nextUrl.toString();
    }
    return resp;
  }

  private async parseResponse<T>(resp: Response): Promise<T> {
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
    const data =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const ErrorCls = STATUS_TO_ERROR[resp.status] ?? ApiError;
    const errOpts = {
      status_code: resp.status,
      error: optionalString(data.error) ?? "unknown",
      detail: optionalString(data.detail),
      error_code: optionalString(data.error_code),
      correlation_id:
        optionalString(data.correlation_id) ??
        resp.headers.get("X-Correlation-ID"),
      kind: optionalString(data.kind),
      field_errors: Array.isArray(data.errors)
        ? (data.errors as FieldError[])
        : null,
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
