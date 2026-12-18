// Paths below are host-relative — `/api/v1` is applied by
// `BaseResource.request`, not written into each path here.
import { BaseResource } from "./base.js";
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
