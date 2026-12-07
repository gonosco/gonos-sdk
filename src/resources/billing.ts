import { BaseResource } from "./base.js";
import type { InvoiceResponse } from "../api-types.js";
import type { Paginated } from "../models.js";

export class BillingResource extends BaseResource {
  list_invoices(
    params: { page?: number; per_page?: number } = {},
  ): Promise<Paginated<InvoiceResponse>> {
    return this.request<Paginated<InvoiceResponse>>({
      method: "GET",
      path: "/billing/invoices",
      query: { page: params.page ?? 1, per_page: params.per_page ?? 25 },
    });
  }

  get_invoice(invoiceId: string): Promise<InvoiceResponse> {
    return this.request<InvoiceResponse>({
      method: "GET",
      path: `/billing/invoices/${encodeURIComponent(invoiceId)}`,
    });
  }

  /**
   * @deprecated Custom deployments only. Use GET /api/v1/organization/settings
   * for the subscription tier and usage.get_quota() for consumption.
   */
  get_subscription(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
      method: "GET",
      path: "/billing/subscription",
    });
  }
}
