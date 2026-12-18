/**
 * Drift gate for the hand-written aliases in ``src/api-types.ts`` (ADR 0183).
 *
 * The aliases reference ``Schemas["<name>"]`` where ``<name>`` is a key in
 * ``components.schemas`` of the committed ``openapi.json``. If the server
 * renames or removes a schema and the alias isn't updated, the alias
 * silently resolves to ``any`` or ``undefined`` — the ``Schemas["X"]`` lookup
 * does NOT fail at compile time when ``X`` is missing, because
 * ``components["schemas"]`` is an interface and index access returns
 * ``undefined`` when the key is absent.
 *
 * This test walks every ``Schemas["<name>"]`` reference in ``api-types.ts``
 * and asserts the key exists in ``openapi.json``'s ``components.schemas``.
 * Runs on the committed spec, not a generated artifact, so it catches drift
 * the moment a spec update lands.
 *
 * Complementary to the ``openapi-contract`` test which asserts that specific
 * operations / payload schemas exist. This one is about the aliases
 * themselves — the layer ADR 0183 established as the SDK's public surface.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

function loadSpecSchemaKeys(): Set<string> {
  const spec = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "openapi.json"), "utf-8"),
  );
  return new Set(Object.keys(spec.components.schemas));
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function extractSchemaReferences(source: string): string[] {
  // Match both Schemas["X"] and components["schemas"]["X"] forms. The
  // aliases file prefers Schemas["X"] but the candidates resource uses
  // components["schemas"]["X"] directly for CandidateSortField. Strips
  // comments so docstring examples don't trip the gate.
  const code = stripComments(source);
  const pattern = /(?:Schemas|components\["schemas"\])\["([^"]+)"\]/g;
  const hits = new Set<string>();
  for (const match of code.matchAll(pattern)) {
    hits.add(match[1]);
  }
  return [...hits].sort();
}

describe("api-types.ts schema aliases", () => {
  const specKeys = loadSpecSchemaKeys();

  it("every Schemas[\"...\"] reference in api-types.ts exists in openapi.json", () => {
    const source = readFileSync(
      resolve(REPO_ROOT, "src", "api-types.ts"),
      "utf-8",
    );
    const referenced = extractSchemaReferences(source);
    expect(referenced.length).toBeGreaterThan(0);
    const missing = referenced.filter((name) => !specKeys.has(name));
    expect(missing).toEqual([]);
  });

  it("every Schemas[\"...\"] reference in src/resources/ exists in openapi.json", () => {
    // Catches drift on aliases built outside api-types.ts (e.g.
    // ``components["schemas"]["CandidateSortField"]`` in candidates.ts).
    const resourceFiles = [
      "candidates.ts",
      "checks.ts",
      "analytics.ts",
      "usage.ts",
      "webhooks.ts",
    ];
    for (const file of resourceFiles) {
      const source = readFileSync(
        resolve(REPO_ROOT, "src", "resources", file),
        "utf-8",
      );
      const referenced = extractSchemaReferences(source);
      const missing = referenced.filter((name) => !specKeys.has(name));
      expect(missing, `${file}: missing schemas ${missing.join(", ")}`).toEqual(
        [],
      );
    }
  });

  it("api.ts does not re-export paths or operations", () => {
    // Fail-loud against someone removing the strip step from the
    // generate pipeline — ADR 0183 drops these from the shipped graph.
    const source = readFileSync(resolve(REPO_ROOT, "src", "api.ts"), "utf-8");
    expect(source).not.toMatch(/export interface paths /);
    expect(source).not.toMatch(/export interface operations /);
    // components must still be present.
    expect(source).toMatch(/export interface components /);
  });

  it("api-types.ts does not import paths or export ResponseBody/RequestBody", () => {
    // Fail-loud against accidental revival of the dropped utilities.
    // Strips block and line comments so ADR references in the docstring
    // don't trip the gate.
    const raw = readFileSync(
      resolve(REPO_ROOT, "src", "api-types.ts"),
      "utf-8",
    );
    const code = stripComments(raw);
    expect(code).not.toMatch(/\bpaths\b/);
    expect(code).not.toMatch(/\bResponseBody\b/);
    expect(code).not.toMatch(/\bRequestBody\b/);
  });
});
