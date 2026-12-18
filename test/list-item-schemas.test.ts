/**
 * Contract guard for ADR 0186 (#3432 A4 bullet 1) — every SDK ``list()``
 * method's declared item type matches the ``openapi.json`` list-item schema
 * the server actually emits on that path.
 *
 * The original drift: four ``list()`` methods declared ``Paginated<XResponse>``
 * (the detail schema) while the server returned ``PaginatedResponse_XListItem_``
 * (slimmer). An integrator typed on the SDK signature read a detail-only
 * field, got ``undefined`` at runtime, no type signal. Review caught none of
 * the four in a year. This guard promotes the catch to test time.
 *
 * Scope: partner (org-authenticated) resource classes with ``list()`` methods.
 * Consumer SDK (if we ship it) is out of this guard's scope per ADR 0186's
 * Non-decisions.
 *
 * Precedent: ``test/api-types-aliases.test.ts`` (openapi walking) +
 * ``test/pagination-triad-coverage.test.ts`` (per-resource parametrization).
 * Mirrors ``gonos/tests/test_sdk/test_list_item_schemas_3432.py``.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

// ``[sourceFile, apiPathUnderV1, expectedSdkItemName]``. Each entry pins:
//
//   - the resource source file under ``src/resources/``;
//   - the server path (``/api/v1`` prefix applied in the assertion);
//   - the SDK item type the resource's ``list()`` should declare.
//
// Adding a new paginated resource means adding a row here. Omit and
// ``every-resource-covered`` fails — the guard can't rot by forgetting.
const CONTRACTS: Array<[sourceFile: string, apiPath: string, expectedItem: string]> = [
  ["candidates.ts", "/candidates", "CandidateListItem"],
  ["checks.ts", "/checks", "CheckListItem"],
  ["disputes.ts", "/disputes", "OrgDisputeListItem"],
  ["consent.ts", "/consent-sessions", "ConsentSessionListItem"],
  ["adverse_actions.ts", "/adverse-actions", "AdverseActionListItem"],
  // Exports + webhooks: server reuses the detail schema for the list
  // endpoint — no per-operation ListItem on the server side. ADR 0186
  // names them as non-offenders.
  ["exports.ts", "/exports", "ExportResponse"],
  ["webhooks.ts", "/webhooks", "WebhookEndpointResponse"],
];

// SDK alias → server schema name. A ``Schemas["X"]`` alias in api-types.ts
// may name a shorter SDK type over a longer server schema. An entry here
// is a documented divergence; a NEW entry is a new drift unless it names
// a legitimate rename.
const SDK_TO_SERVER_SCHEMA: Record<string, string> = {
  // ADR 0186 names this alias explicitly in its "not an offender" set:
  // ``ExportResponse = Schemas["ExportJobResponse"]`` — SDK has the short
  // name, server emits the longer schema name; both resolve to the same
  // shape at the type level.
  ExportResponse: "ExportJobResponse",
};

interface OpenApiSpec {
  paths: Record<string, Record<string, {
    responses?: Record<string, {
      content?: Record<string, { schema?: { $ref?: string; allOf?: Array<{ $ref?: string }> } }>;
    }>;
  }>>;
  components: { schemas: Record<string, unknown> };
}

function loadSpec(): OpenApiSpec {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, "openapi.json"), "utf-8"));
}

function readResourceSource(file: string): string {
  return readFileSync(resolve(REPO_ROOT, "src/resources", file), "utf-8");
}

/** Extract the SDK's declared item type from a resource ``list()`` source.
 *
 * Two valid shapes:
 *   1. ``Promise<Paginated<X>>`` — matches the pagination helper's generic.
 *      Returns ``X``.
 *   2. ``Promise<YPage>`` — a ``Schemas["PaginatedResponse_Z_"]`` alias in
 *      ``api-types.ts``. Returns ``Z`` by looking up the alias body (the
 *      alias name itself doesn't name the item uniformly: ``CandidateListPage``
 *      → ``CandidateListItem`` but ``WebhookEndpointPage`` →
 *      ``WebhookEndpointResponse``).
 *
 * Returns ``null`` only if the return type doesn't match either shape.
 */
function declaredItemType(source: string, apiTypesSource: string): string | null {
  // Locate ``list(...)...: Promise<`` and balance-match the closing ``>``
  // so a nested ``Paginated<X>`` captures the full inner type. A regex
  // with ``[^>]`` or non-greedy ``.+?`` silently truncates at the inner
  // ``>`` and misreports the item type as ``Paginated<X`` (no closing).
  const headerMatch = source.match(/\blist\s*\([^)]*\)\s*:\s*Promise</);
  if (!headerMatch) return null;
  const start = (headerMatch.index ?? 0) + headerMatch[0].length;
  let depth = 1;
  let end = start;
  while (end < source.length && depth > 0) {
    const c = source[end]!;
    if (c === "<") depth++;
    else if (c === ">") depth--;
    end++;
  }
  if (depth !== 0) return null;
  const returnType = source.slice(start, end - 1).trim();
  // Form 1: Paginated<X>
  const paginatedMatch = returnType.match(/^Paginated<(\w+)>$/);
  if (paginatedMatch) return paginatedMatch[1]!;
  // Form 2: a named alias (e.g. WebhookEndpointPage, CandidateListPage).
  // Look it up in api-types.ts as ``Schemas["PaginatedResponse_X_"]``.
  const aliasMatch = returnType.match(/^(\w+)$/);
  if (!aliasMatch) return null;
  const aliasName = aliasMatch[1]!;
  const aliasBodyRegex = new RegExp(
    `export\\s+type\\s+${aliasName}\\s*=\\s*Schemas\\[["']PaginatedResponse_(\\w+?)_["']\\]`,
  );
  const bodyMatch = apiTypesSource.match(aliasBodyRegex);
  if (bodyMatch) return bodyMatch[1]!;
  return null;
}

/** Extract ``X`` from the server's ``PaginatedResponse_X_`` for a path. */
function serverPaginatedItem(spec: OpenApiSpec, apiPath: string): string {
  const fullPath = `/api/v1${apiPath}`;
  const pathItem = spec.paths[fullPath];
  if (!pathItem) throw new Error(`openapi.json has no path ${fullPath}`);
  const getOp = pathItem.get;
  if (!getOp) throw new Error(`openapi.json path ${fullPath} has no GET operation`);
  const schema = getOp.responses?.["200"]?.content?.["application/json"]?.schema;
  if (!schema) throw new Error(`openapi.json GET ${fullPath} has no 200 schema`);
  const ref = schema.$ref ?? schema.allOf?.[0]?.$ref ?? "";
  if (!ref) throw new Error(`openapi.json GET ${fullPath} has no $ref`);
  const name = ref.split("/").pop() ?? "";
  // Strip PaginatedResponse_ prefix + trailing _. Server names like
  // ``gonos__schemas__common__PaginatedResponse_X___1`` also match; the
  // item is still the first ``_X_`` segment.
  const match = name.match(/PaginatedResponse_(\w+?)_/);
  if (!match) {
    throw new Error(
      `openapi.json GET ${fullPath} 200 ref ${name} does not match PaginatedResponse_X_`,
    );
  }
  return match[1]!;
}

function expectedServerName(sdkItem: string): string {
  return SDK_TO_SERVER_SCHEMA[sdkItem] ?? sdkItem;
}

describe("ADR 0186 — SDK list() item types match openapi.json", () => {
  const spec = loadSpec();
  const apiTypesSource = readFileSync(resolve(REPO_ROOT, "src/api-types.ts"), "utf-8");

  for (const [sourceFile, apiPath, expectedItem] of CONTRACTS) {
    it(`${sourceFile}: list() declares ${expectedItem} and openapi emits the same`, () => {
      const source = readResourceSource(sourceFile);
      const declared = declaredItemType(source, apiTypesSource);
      expect(declared, `${sourceFile}.list() return type not parseable — refactor broke the guard`).not.toBeNull();
      expect(declared).toBe(expectedItem);

      const serverItem = serverPaginatedItem(spec, apiPath);
      const expectedServer = expectedServerName(expectedItem);
      expect(serverItem, (
        `${sourceFile}: SDK types resolve to ${declared} ` +
        `(server schema ${expectedServer}) but openapi emits ` +
        `PaginatedResponse_${serverItem}_. Fix: switch the SDK type to ` +
        `match, or add SDK_TO_SERVER_SCHEMA[${expectedItem}] = "${serverItem}" ` +
        `if the two names differ legitimately.`
      )).toBe(expectedServer);
    });
  }

  it("every resource with a Paginated<X> list() is covered", () => {
    const resourcesDir = resolve(REPO_ROOT, "src/resources");
    // Node ESM doesn't offer a sync readdir on this import path; use fs sync.
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    const files = readdirSync(resourcesDir).filter((f) => f.endsWith(".ts") && !f.startsWith("_") && f !== "base.ts");
    const registered = new Set(CONTRACTS.map(([file]) => file));
    const missing: string[] = [];
    for (const file of files) {
      const source = readFileSync(resolve(resourcesDir, file), "utf-8");
      // Resource is in scope if its list() returns either Paginated<X>
      // or XListPage. Resources returning bare arrays (ats, drug_tests,
      // verified_domains) are outside ADR 0185's triad and so outside
      // this guard — the same policy the Python side applies.
      const hasPaginatedListItem = /\blist\s*\([^)]*\)\s*:\s*Promise<(Paginated<\w+>|\w+ListPage)>/.test(source);
      if (hasPaginatedListItem && !registered.has(file)) missing.push(file);
    }
    expect(missing, (
      `Resources with Paginated<X> list() missing from CONTRACTS: ` +
      `${missing.join(", ")}. Add an entry with the api path and expected ` +
      `SDK item type.`
    )).toEqual([]);
  });
});
