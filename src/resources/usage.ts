import type { ResponseBody } from "../api-types.js";
import { BaseResource } from "./base.js";

export class UsageResource extends BaseResource {
  /** Aggregated usage for a YYYY-MM billing period. Defaults to the current period. */
  getSummary(
    params: { billing_period?: string } = {},
  ): Promise<ResponseBody<"/api/v1/usage/summary", "get">> {
    return this.request({ method: "GET", path: "/usage/summary", query: params });
  }

  /** @deprecated Custom deployments only. Use getSummary() for the public API. */
  async get_summary(): Promise<Array<Record<string, unknown>>> {
    const data = await this.request<
      Array<Record<string, unknown>> | { items?: Array<Record<string, unknown>> }
    >({ method: "GET", path: "/usage" });
    if (Array.isArray(data)) return data;
    return data.items ?? [];
  }

  get_quota(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({ method: "GET", path: "/usage/quota" });
  }
}
