// Paths below are host-relative — `/api/v1` is applied by
// `BaseResource.request`, not written into each path here.
import { BaseResource } from "./base.js";
import {
  type ListAllParams,
  paginatedListAll,
  paginatedStream,
} from "../_pagination.js";
import type {
  CandidateCreateBody,
  CandidateListItem,
  CandidateListPage,
  CandidateResponse,
  CandidateUpdateBody,
  components,
} from "../api-types.js";

/**
 * Params for ``client.candidates.create()``.
 *
 * @deprecated Prefer ``CandidateCreateBody`` (re-exported from ``@gonos/sdk``)
 * — the generated spec type covers every field the server accepts. This
 * hand-written interface pinned an 11-field subset and silently dropped
 * ``middle_name``, ``name_prefix``, ``name_suffix``, ``alternate_email``,
 * ``address_line2``, ``address_country``, ``preferred_language``,
 * ``preferred_notification_channel``, and ``accommodation_requested``.
 * Kept as a type alias for source compat; new call sites should use the
 * generated body type directly. Removal is a semver-major bump (#654).
 */
export type CandidateCreateParams = CandidateCreateBody;

/**
 * Query parameters accepted by ``GET /api/v1/candidates``. Hand-written
 * from the openapi spec (ADR 0183) because ``paths`` is no longer
 * reachable from the shipped type graph. Null-wrapped fields are flattened
 * — an unset filter is ``undefined``, not ``null``.
 */
export interface CandidateListParams {
  /** Filter by external ID. */
  external_id?: string;
  /** Filter candidates created at or after this ISO 8601 timestamp. */
  created_after?: string;
  /** Filter candidates created at or before this ISO 8601 timestamp. */
  created_before?: string;
  /** Field to sort by. Default ``created_at``. */
  sort_by?: components["schemas"]["CandidateSortField"];
  /** Sort order. Default ``desc``. */
  sort_order?: "asc" | "desc";
  /** 1-indexed page number. Default 1, max 400. */
  page?: number;
  /** Items per page. Default 50, max 100. */
  per_page?: number;
}

export class CandidatesResource extends BaseResource {
  create(
    params: CandidateCreateBody & { idempotency_key?: string },
  ): Promise<CandidateResponse> {
    const { idempotency_key, ...body } = params;
    return this.request<CandidateResponse>({
      method: "POST",
      path: "/candidates",
      body,
      headers: idempotency_key ? { "Idempotency-Key": idempotency_key } : undefined,
    });
  }

  get(candidateId: string): Promise<CandidateResponse> {
    return this.request<CandidateResponse>({ method: "GET", path: `/candidates/${encodeURIComponent(candidateId)}` });
  }

  list(params: CandidateListParams = {}): Promise<CandidateListPage> {
    return this.request<CandidateListPage>({
      method: "GET",
      path: "/candidates",
      query: { ...params, page: params.page ?? 1, per_page: params.per_page ?? 25 },
    });
  }

  /** Walk every candidate page-by-page (ADR 0185). */
  stream(params: CandidateListParams = {}): AsyncGenerator<CandidateListItem> {
    return paginatedStream((p) => this.list(p), params);
  }

  /**
   * Collect candidates across pages with an opt-in maxItems cap
   * (ADR 0185 — cap defaulted to 10_000, raises on overshoot).
   * Pass ``maxItems: null`` to opt out when the data set is known
   * to be bounded.
   */
  listAll(
    params: ListAllParams & Omit<CandidateListParams, "page" | "per_page"> = {},
  ): Promise<CandidateListItem[]> {
    return paginatedListAll((p) => this.list(p), params, "candidates");
  }

  update(candidateId: string, fields: CandidateUpdateBody): Promise<CandidateResponse> {
    return this.request<CandidateResponse>({
      method: "PATCH",
      path: `/candidates/${encodeURIComponent(candidateId)}`,
      body: fields,
    });
  }

  /**
   * Create-or-update a candidate keyed by the partner-side ``external_id``.
   *
   * Wraps ``PUT /candidates/by-external-id/{external_id}``. Prefer this over
   * the ``create`` → ``DUPLICATE_EXTERNAL_ID`` → look-up-and-``update`` dance
   * every retry pattern needs. Returns the merged candidate whether it was
   * created (201) or updated (200); the transport status is not exposed.
   *
   * The URL identifies the row; any ``external_id`` on the body is ignored.
   */
  upsert(
    params: { external_id: string; idempotency_key?: string } & Omit<
      CandidateCreateBody,
      "external_id"
    >,
  ): Promise<CandidateResponse> {
    const { external_id, idempotency_key, ...body } = params;
    return this.request<CandidateResponse>({
      method: "PUT",
      path: `/candidates/by-external-id/${encodeURIComponent(external_id)}`,
      body,
      headers: idempotency_key ? { "Idempotency-Key": idempotency_key } : undefined,
    });
  }

  delete(candidateId: string): Promise<void> {
    return this.request<void>({ method: "DELETE", path: `/candidates/${encodeURIComponent(candidateId)}` });
  }
}
