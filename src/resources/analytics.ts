import type { ResponseBody } from "../api-types.js";
import { BaseResource } from "./base.js";

export class AnalyticsResource extends BaseResource {
  /** Current check, dispute, and review counters. */
  get_dashboard(): Promise<ResponseBody<"/api/v1/analytics/dashboard", "get">> {
    return this.request({ method: "GET", path: "/analytics/dashboard" });
  }

  /** Daily check, dispute, and adverse-action counts for a date range. */
  get_timeseries(
    params: { from_date?: string; to_date?: string } = {},
  ): Promise<ResponseBody<"/api/v1/analytics/timeseries", "get">> {
    return this.request({ method: "GET", path: "/analytics/timeseries", query: params });
  }

  /** @deprecated Custom deployments only. Use get_dashboard() for current counters. */
  get_overview(
    params: { start_date?: string; end_date?: string } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
      method: "GET",
      path: "/analytics/overview",
      query: { start_date: params.start_date, end_date: params.end_date },
    });
  }

  /** @deprecated Custom deployments only. Use get_timeseries() for date ranges. */
  get_check_volume(
    params: { start_date?: string; end_date?: string } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({
      method: "GET",
      path: "/analytics/check-volume",
      query: { start_date: params.start_date, end_date: params.end_date },
    });
  }
}
