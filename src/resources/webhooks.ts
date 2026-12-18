import { BaseResource } from "./base.js";
import type {
  WebhookDeliveryListResponse,
  WebhookDeliveryPage,
  WebhookDeliveryResponse,
  WebhookEndpointCreateBody,
  WebhookEndpointCreateResponse,
  WebhookEndpointPage,
  WebhookEndpointResponse,
  WebhookEndpointUpdateBody,
  WebhookEventPage,
  WebhookReplayResponse,
  WebhookTestResponse,
  WebhookVerifyResponse,
} from "../api-types.js";

/** Filters accepted by ``webhooks.listDeliveries``. */
export interface WebhookDeliveriesListParams {
  event_type?: string;
  status?: "delivered" | "failed" | "pending";
  page?: number;
  per_page?: number;
}

export class WebhooksResource extends BaseResource {
  /** Requires the `webhooks:write` API key scope. */
  create(params: WebhookEndpointCreateBody): Promise<WebhookEndpointCreateResponse> {
    return this.request<WebhookEndpointCreateResponse>({
      method: "POST",
      path: "/webhooks",
      body: params,
    });
  }

  /**
   * List one page of webhook endpoints.
   *
   * ADR 0185: breaking change from 0.8.0. Previously returned the
   * bare `WebhookEndpointResponse[]` after unwrapping `items`,
   * silently dropping `has_next`, `pages`, `total` and everything
   * past page 1. Now returns the full `WebhookEndpointPage`
   * (= `Paginated<WebhookEndpointResponse>`) the server emits. Use
   * `stream()` for lazy iteration or `listAll()` to collect every
   * page.
   *
   * Requires the `webhooks:read` API key scope.
   */
  list(
    params: { page?: number; per_page?: number } = {},
  ): Promise<WebhookEndpointPage> {
    return this.request<WebhookEndpointPage>({
      method: "GET",
      path: "/webhooks",
      query: { ...params, page: params.page ?? 1, per_page: params.per_page ?? 25 },
    });
  }

  /**
   * Walk webhook endpoints page-by-page, yielding each item as it
   * arrives. Starts at `params.page ?? 1`, stops when the server
   * reports `has_next: false`. Cancellation via the caller's
   * `break` — one page in flight at a time, so breaking mid-
   * iteration never leaves a prefetch in-flight.
   *
   * Composes with ADR 0184: each page's fetch gets its own retry
   * budget (`maxElapsedMs` resets per page).
   */
  async *stream(
    params: { page?: number; per_page?: number } = {},
  ): AsyncGenerator<WebhookEndpointResponse> {
    let page = params.page ?? 1;
    while (true) {
      const result = await this.list({ ...params, page });
      yield* result.items;
      if (!result.has_next) return;
      page++;
    }
  }

  /**
   * Collect every webhook endpoint into a single array.
   *
   * `maxItems` (default 10_000) caps the collection — on overshoot
   * the method raises with the already-collected prefix available
   * on the error's `collected` field. Pass `maxItems: null` to opt
   * out when the data set is known to be bounded.
   *
   * No global deadline across pages: ADR 0184's `maxElapsedMs`
   * resets per page, so `listAll()` can spend up to
   * `pages × maxElapsedMs` cumulative. Callers needing a wall-clock
   * bound use `stream()` with their own timer.
   */
  async listAll(
    params: { page?: number; per_page?: number; maxItems?: number | null } = {},
  ): Promise<WebhookEndpointResponse[]> {
    const { maxItems = 10_000, ...rest } = params;
    const results: WebhookEndpointResponse[] = [];
    for await (const item of this.stream(rest)) {
      results.push(item);
      if (maxItems !== null && results.length > maxItems) {
        const err = new Error(
          `webhooks.listAll exceeded maxItems=${maxItems}; server may be returning ` +
            `has_next=true forever, or set a larger maxItems (pass null to opt out).`,
        );
        (err as Error & { collected?: unknown[] }).collected = results;
        throw err;
      }
    }
    return results;
  }

  /** Requires the `webhooks:write` API key scope. */
  delete(endpointId: string): Promise<void> {
    return this.request<void>({
      method: "DELETE",
      path: `/webhooks/${encodeURIComponent(endpointId)}`,
    });
  }

  /** Read the webhook event catalog and its supported payload fields. */
  listEventTypes(params: { page?: number; per_page?: number } = {}): Promise<WebhookEventPage> {
    return this.request<WebhookEventPage>({
      method: "GET",
      path: "/webhooks/events",
      query: params,
    });
  }

  /** Update an endpoint. Passing events replaces its subscription list. */
  update(endpointId: string, params: WebhookEndpointUpdateBody): Promise<WebhookEndpointResponse> {
    return this.request<WebhookEndpointResponse>({
      method: "PATCH",
      path: `/webhooks/${encodeURIComponent(endpointId)}`,
      body: params,
    });
  }

  /**
   * Challenge the endpoint to prove it wants Gonos traffic.
   *
   * POSTs a signed ``endpoint.verification_challenge`` carrying a
   * single-use nonce. The receiver must echo that nonce back in the
   * same response (``X-Gonos-Challenge`` header, JSON
   * ``{"challenge": "..."}``, or bare string body). Anything else
   * leaves the endpoint unverified.
   *
   * Not the same check as ``testPing`` — the test ping sends
   * ``X-Gonos-Ping: true``, which receivers may 2xx without reading, so
   * it proves reachability only.
   *
   * Requires the `webhooks:write` API key scope.
   */
  verify(endpointId: string): Promise<WebhookVerifyResponse> {
    return this.request<WebhookVerifyResponse>({
      method: "POST",
      path: `/webhooks/${encodeURIComponent(endpointId)}/verify`,
    });
  }

  /**
   * Send a ``test.ping`` event to verify the endpoint is reachable.
   *
   * The payload carries the organization ID and a timestamp; the
   * endpoint should return 2xx. This does NOT create a delivery record
   * and does not prove the endpoint agreed to receive Gonos events —
   * use ``verify`` for that.
   *
   * Refused with ``ENDPOINT_INACTIVE`` if the endpoint is disabled;
   * ``verify`` deliberately allows inactive endpoints (so an operator
   * can prove reachability before enabling), so the two methods differ
   * on this guard.
   *
   * Requires the `webhooks:write` API key scope.
   */
  testPing(endpointId: string): Promise<WebhookTestResponse> {
    return this.request<WebhookTestResponse>({
      method: "POST",
      path: `/webhooks/${encodeURIComponent(endpointId)}/test`,
    });
  }

  /**
   * List webhook deliveries across every endpoint on the organization.
   *
   * ``status`` accepts ``"delivered"``, ``"failed"``, or ``"pending"``.
   * ``event_type`` filters by the published event name
   * (``"check.completed"``, ``"consent_session.completed"``, etc.).
   * Omit a filter to include every value.
   *
   * Requires the `webhooks:read` API key scope.
   */
  listDeliveries(params?: WebhookDeliveriesListParams): Promise<WebhookDeliveryListResponse> {
    const query: Record<string, string | number | boolean | undefined> = {};
    if (params?.event_type !== undefined) query.event_type = params.event_type;
    if (params?.status !== undefined) query.status = params.status;
    if (params?.page !== undefined) query.page = params.page;
    if (params?.per_page !== undefined) query.per_page = params.per_page;
    return this.request<WebhookDeliveryListResponse>({
      method: "GET",
      path: "/webhooks/deliveries",
      query: Object.keys(query).length ? query : undefined,
    });
  }

  /** List deliveries for one endpoint with the same filters as listDeliveries. */
  listEndpointDeliveries(
    endpointId: string,
    params?: WebhookDeliveriesListParams,
  ): Promise<WebhookDeliveryPage> {
    return this.request<WebhookDeliveryPage>({
      method: "GET",
      path: `/webhooks/${encodeURIComponent(endpointId)}/deliveries`,
      query: params ? { ...params } : undefined,
    });
  }

  /**
   * Fetch a single delivery by ID.
   *
   * Returns the delivery row Gonos stored — the signed payload sent, the
   * endpoint response (``response_body``, ``response_headers``,
   * ``status_code``, ``response_time_ms``), the current attempt counter
   * and next retry time, and the terminal state (``delivered_at`` /
   * ``failed_at``). Response headers exclude auth-bearing names per
   * gonos ADR 0120. Prior retry attempts overwrite the row rather than
   * accumulating, so this is the current state, not a full history.
   *
   * Requires the `webhooks:read` API key scope.
   */
  getDelivery(deliveryId: string): Promise<WebhookDeliveryResponse> {
    return this.request<WebhookDeliveryResponse>({
      method: "GET",
      path: `/webhooks/deliveries/${encodeURIComponent(deliveryId)}`,
    });
  }

  /**
   * Re-enqueue a permanently failed delivery for retry.
   *
   * Refused for deliveries not in a terminal failed state, and refused
   * when the endpoint is inactive — the worker would skip the delivery
   * and leave a reset row looking pending forever. All refusals carry a
   * typed ``error_code`` on the 422 response (``NOT_FAILED``,
   * ``ENDPOINT_INACTIVE``, ``ENDPOINT_NOT_VERIFIED``).
   * ``ENDPOINT_NOT_VERIFIED`` fires only when the server runs with
   * webhook-verification enforcement on.
   *
   * Requires the `webhooks:write` API key scope.
   */
  replayDelivery(deliveryId: string): Promise<WebhookReplayResponse> {
    return this.request<WebhookReplayResponse>({
      method: "POST",
      path: `/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`,
    });
  }
}
