/**
 * Shared pagination helpers for every list-returning SDK resource
 * (ADR 0185).
 *
 * The retry policy (ADR 0184) composes cleanly because the retry
 * loop lives inside `client.request()`, so each page's fetch gets
 * its own `maxElapsedMs` budget. `paginatedStream` and
 * `paginatedListAll` are page-sequential — one page in flight at a
 * time — so breaking mid-iteration never leaves a prefetch
 * outstanding.
 *
 * Reference impl shipped first on `WebhooksResource` (gonos-sdk#156)
 * and is replicated here as a shared helper so the 5 other
 * already-paginated resources (`checks`, `disputes`, `consent`,
 * `adverse_actions`, `exports`) plus `candidates` get the same
 * behaviour with ~3 lines each instead of ~30.
 */

import type { Paginated } from "./models.js";

/** Params every paginated list method accepts. */
export interface PaginationParams {
  page?: number;
  per_page?: number;
}

/** Signature every paginated list method satisfies. */
export type ListFn<T, P extends PaginationParams> = (
  params: P,
) => Promise<Paginated<T>>;

/**
 * Walk a paginated endpoint page-by-page, yielding each item as it
 * arrives. Starts at `params.page ?? 1`, stops when the server
 * reports `has_next: false`. Page-sequential: one page in flight at
 * a time, so the caller's `break` stops fetching with the current
 * page's remaining items un-yielded and no prefetch pending.
 */
export async function* paginatedStream<T, P extends PaginationParams>(
  listFn: ListFn<T, P>,
  params: P,
): AsyncGenerator<T> {
  let page = params.page ?? 1;
  while (true) {
    const result = await listFn({ ...params, page } as P);
    yield* result.items;
    if (!result.has_next) return;
    page++;
  }
}

/** Params accepted by every `listAll` wrapper. */
export interface ListAllParams extends PaginationParams {
  /**
   * Maximum items to collect before raising. Defaults to 10_000.
   * Pass `null` to opt out of the cap when the data set is known
   * to be bounded.
   */
  maxItems?: number | null;
}

/**
 * Collect every item across all pages into a single array.
 *
 * `maxItems` (default 10_000) caps the collection — on overshoot
 * the method raises with the already-collected prefix on the
 * error's `collected` field. Pass `maxItems: null` to opt out when
 * the data set is known to be bounded.
 *
 * No global deadline across pages: ADR 0184's `maxElapsedMs` resets
 * per page, so `listAll` can spend up to `pages × maxElapsedMs`
 * cumulative. Callers needing a wall-clock bound use the stream
 * helper with their own timer.
 */
export async function paginatedListAll<T, P extends PaginationParams>(
  listFn: ListFn<T, P>,
  params: ListAllParams & Omit<P, "page" | "per_page">,
  resourceName: string,
): Promise<T[]> {
  const { maxItems = 10_000, ...rest } = params;
  const streamParams = rest as unknown as P;
  const results: T[] = [];
  for await (const item of paginatedStream<T, P>(listFn, streamParams)) {
    results.push(item);
    if (maxItems !== null && results.length > maxItems) {
      const err = new Error(
        `${resourceName}.listAll exceeded maxItems=${maxItems}; ` +
          `server may be returning has_next=true forever, or set a larger ` +
          `maxItems (pass null to opt out).`,
      );
      (err as Error & { collected?: unknown[] }).collected = results;
      throw err;
    }
  }
  return results;
}
