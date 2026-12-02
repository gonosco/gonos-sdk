import { BaseResource } from "./base.js";
import type {
  WebhookEndpointCreateBody,
  WebhookEndpointResponse,
} from "../api-types.js";

/** Filters accepted by ``webhooks.listDeliveries``. */
export interface WebhookDeliveriesListParams {
  event_type?: string;
  status?: "delivered" | "failed" | "pending";
  page?: number;
  per_page?: number;
}

export class WebhooksResource extends BaseResource {
  create(params: WebhookEndpointCreateBody): Promise<WebhookEndpointResponse> {
    return this.request<WebhookEndpointResponse>({
      method: "POST",
      path: "/webhooks/endpoints",
      body: params,
    });
  }

  async list(): Promise<WebhookEndpointResponse[]> {
    const data = await this.request<{ items?: WebhookEndpointResponse[] } | WebhookEndpointResponse[]>({
      method: "GET",
      path: "/webhooks/endpoints",
    });
    if (Array.isArray(data)) return data;
    return data.items ?? [];
  }

  delete(endpointId: string): Promise<void> {
    return this.request<void>({
      method: "DELETE",
      path: `/webhooks/endpoints/${encodeURIComponent(endpointId)}`,
    });
  }

  // -------------------------------------------------------------------- //
  // Added to mirror gonos#3070 which shipped the same five methods on the
  // Python SDK. Backend routes have always been available; only the SDK
  // surface was missing. Return opaque ``Record<string, unknown>`` for
  // the same reason the Python SDK uses ``dict[str, Any]`` — typed
  // responses can land alongside the typed-error-code work.
  // -------------------------------------------------------------------- //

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
   */
  verify(endpointId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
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
   */
  testPing(endpointId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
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
   */
  listDeliveries(params?: WebhookDeliveriesListParams): Promise<Record<string, unknown>> {
    const query: Record<string, string | number | boolean | undefined> = {};
    if (params?.event_type !== undefined) query.event_type = params.event_type;
    if (params?.status !== undefined) query.status = params.status;
    if (params?.page !== undefined) query.page = params.page;
    if (params?.per_page !== undefined) query.per_page = params.per_page;
    return this.request<Record<string, unknown>>({
      method: "GET",
      path: "/webhooks/deliveries",
      query: Object.keys(query).length ? query : undefined,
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
   */
  getDelivery(deliveryId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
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
   */
  replayDelivery(deliveryId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
      method: "POST",
      path: `/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`,
    });
  }
}
