// Paths below are host-relative — `/api/v1` is applied by
// `BaseResource.request`, not written into each path here.
import { BaseResource } from "./base.js";
import { GonosError } from "../errors.js";
import {
  type ListAllParams,
  paginatedListAll,
  paginatedStream,
} from "../_pagination.js";
import type { CertificationResponse, CheckCreateBody, CheckListItem, CheckResponse } from "../api-types.js";
import type { Paginated } from "../models.js";

interface ChecksListParams {
  page?: number;
  per_page?: number;
  status?: string;
}

/** Client parameters preserve the generated API body, except package may
 * default to standard. Purpose and the requesting party's certification
 * must be provided explicitly; employment also requires the canonical
 * certification hash. Never derive an affirmation from a fetched hash.
 */
export type CheckCreateParams = Omit<
  CheckCreateBody,
  "package" | "purpose_certification" | "permissible_purpose" | "certification_text_hash"
> & {
    package?: CheckCreateBody["package"];
    purpose_certification: true;
    /** Set to make creation idempotent (sent as the ``Idempotency-Key`` header). */
    idempotency_key?: string;
    /**
     * @deprecated Set the candidate's ``last_name`` to a ``SANDBOX*`` prefix
     * instead. This header path forces a lower-level fixture outcome via a
     * separate vocabulary (``clear/hit/multi_hit/disputed/error/timeout``)
     * that doesn't match the production output vocabulary
     * (``clear/consider/review``) — Selky flagged the mismatch as a real
     * DX problem (#733). The SANDBOX*-name pattern is the industry standard
     * (Stripe test cards, Plaid ``override_username``, etc.) and produces
     * the same output vocabulary in sandbox and prod:
     *
     *     await client.candidates.create({ first_name: "Test", last_name: "SANDBOXCLEAR" });
     *     // Use create() only after the requesting party has certified the purpose.
     *     // → check.disposition = "clear" in the webhook, same as prod
     *
     * See the OpenAPI CandidateCreate fixture catalog for current sandbox names.
     *
     * This param will be removed in the 1.0 release. On a sandbox
     * (``gn_test_*``) key the header still ships; on a live (``gn_live_*``)
     * key the SDK still throws ``GonosError`` as before.
     */
    disposition?: "clear" | "hit" | "multi_hit" | "disputed" | "error" | "timeout";
  } & (
    | { permissible_purpose: "employment"; certification_text_hash: string }
    | { permissible_purpose: Exclude<CheckCreateBody["permissible_purpose"], "employment">; certification_text_hash?: string | null }
  );

export class ChecksResource extends BaseResource {
  /** Read the canonical certification text and hash to present to the authorized requesting party.
   * Fetching this text is not itself a certification. Store the affirmative decision separately.
   */
  getCertification(purpose: CheckCreateBody["permissible_purpose"]): Promise<CertificationResponse> {
    return this.request({ method: "GET", path: `/certifications/${encodeURIComponent(purpose)}` });
  }

  create(params: CheckCreateParams): Promise<CheckResponse> {
    const { idempotency_key, disposition, package: pkg = "standard", ...bodyFields } = params;

    if (disposition !== undefined && !this.client.isSandboxKey) {
      // Fail fast client-side. The server would also 403 this, but a
      // synchronous throw at the call site is easier to trace than a
      // rejected promise from ``X-Gonos-Test-Disposition was sent on
      // a live API key``.
      throw new GonosError(
        `disposition="${disposition}" is sandbox-only. Use a gn_test_ API key ` +
          "to send X-Gonos-Test-Disposition; a live (gn_live_) key rejects it.",
      );
    }

    // These are the requesting party's attestations, not inferred defaults.
    // The backend remains authoritative for purpose, entitlement and hash validity.
    if (typeof params.permissible_purpose !== "string" || !params.permissible_purpose.trim()) {
      throw new GonosError("An explicit permissible_purpose is required to create a check.");
    }
    if (params.purpose_certification !== true) {
      throw new GonosError("The requesting party must explicitly certify the permissible purpose before creating a check.");
    }
    if (params.permissible_purpose === "employment" &&
        (typeof params.certification_text_hash !== "string" || !params.certification_text_hash.trim())) {
      throw new GonosError("Employment checks require certification_text_hash from the canonical text after the authorized requesting party has certified it. Use checks.getCertification() to retrieve the text.");
    }

    const body: CheckCreateBody = { ...bodyFields, package: pkg };

    const headers: Record<string, string> = {};
    if (idempotency_key) headers["Idempotency-Key"] = idempotency_key;
    if (disposition) headers["X-Gonos-Test-Disposition"] = disposition;

    return this.request<CheckResponse>({
      method: "POST",
      path: "/checks",
      body,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    });
  }

  submit(checkId: string): Promise<CheckResponse> {
    return this.request<CheckResponse>({ method: "POST", path: `/checks/${encodeURIComponent(checkId)}/submit` });
  }

  get(checkId: string): Promise<CheckResponse> {
    return this.request<CheckResponse>({ method: "GET", path: `/checks/${encodeURIComponent(checkId)}` });
  }

  list(params: ChecksListParams = {}): Promise<Paginated<CheckListItem>> {
    return this.request<Paginated<CheckListItem>>({
      method: "GET",
      path: "/checks",
      query: {
        page: params.page ?? 1,
        per_page: params.per_page ?? 25,
        status: params.status,
      },
    });
  }

  /** Walk every check page-by-page (ADR 0185). */
  stream(params: ChecksListParams = {}): AsyncGenerator<CheckListItem> {
    return paginatedStream((p) => this.list(p), params);
  }

  /** Collect every check with an opt-in maxItems cap (ADR 0185). */
  listAll(
    params: ListAllParams & { status?: string } = {},
  ): Promise<CheckListItem[]> {
    return paginatedListAll((p) => this.list(p), params, "checks");
  }

  cancel(checkId: string): Promise<CheckResponse> {
    return this.request<CheckResponse>({ method: "POST", path: `/checks/${encodeURIComponent(checkId)}/cancel` });
  }
}
