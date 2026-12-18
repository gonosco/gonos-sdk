import { BaseResource } from "./base.js";
import {
  type ListAllParams,
  paginatedListAll,
  paginatedStream,
} from "../_pagination.js";
import type {
  AdverseActionCreateBody,
  AdverseActionListItem,
  AdverseActionResponse,
} from "../api-types.js";
import type { Paginated } from "../models.js";

/**
 * Params for ``client.adverse_actions.create()``.
 *
 * @deprecated Prefer ``AdverseActionCreateBody`` (re-exported from
 * ``@gonos/sdk``). The generated spec type covers ``credit_score_disclosure``
 * and ``waiting_period_days`` — both silently dropped by this hand-written
 * interface. Kept as a type alias so existing imports resolve. Removal is
 * a semver-major bump (#654).
 */
export type AdverseActionCreateParams = AdverseActionCreateBody;

export class AdverseActionsResource extends BaseResource {
  create(params: AdverseActionCreateBody): Promise<AdverseActionResponse> {
    return this.request<AdverseActionResponse>({
      method: "POST",
      path: "/adverse-actions",
      body: params,
    });
  }

  get(actionId: string): Promise<AdverseActionResponse> {
    return this.request<AdverseActionResponse>({
      method: "GET",
      path: `/adverse-actions/${encodeURIComponent(actionId)}`,
    });
  }

  list(
    params: { page?: number; per_page?: number } = {},
  ): Promise<Paginated<AdverseActionListItem>> {
    return this.request<Paginated<AdverseActionListItem>>({
      method: "GET",
      path: "/adverse-actions",
      query: { page: params.page ?? 1, per_page: params.per_page ?? 25 },
    });
  }

  /** Walk every adverse action page-by-page (ADR 0185). */
  stream(
    params: { page?: number; per_page?: number } = {},
  ): AsyncGenerator<AdverseActionListItem> {
    return paginatedStream((p) => this.list(p), params);
  }

  /** Collect every adverse action with an opt-in maxItems cap (ADR 0185). */
  listAll(params: ListAllParams = {}): Promise<AdverseActionListItem[]> {
    return paginatedListAll((p) => this.list(p), params, "adverse_actions");
  }

  finalize(actionId: string, params: { platform_decision: string }): Promise<AdverseActionResponse> {
    return this.request<AdverseActionResponse>({
      method: "POST",
      path: `/adverse-actions/${encodeURIComponent(actionId)}/finalize`,
      body: { platform_decision: params.platform_decision },
    });
  }
}
