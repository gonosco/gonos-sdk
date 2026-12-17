#!/usr/bin/env node
/**
 * Generate ``src/statuses.generated.ts`` from ``openapi.json``.
 *
 * TypeScript mirror of ``gonos#3477``'s Python generator. Selky's
 * 2026-12-17 integrator feedback (DX item J): every receiver was
 * hand-rolling string literals when writing a ``switch`` over
 * ``check.status`` / ``report.status`` / ``adverse_action.status``
 * because the SDK did not expose typed lifecycle enums. Any new status
 * landed server-side silently misroutes integrator branching — the
 * switch compiles, TypeScript says nothing, the new value drops
 * through the default arm.
 *
 * Reads the committed ``openapi.json``'s ``components.schemas`` for
 * enum-typed string schemas on an explicit allowlist. A new server-side
 * enum is NOT auto-vendored: deciding what a stable public SDK surface
 * looks like is a per-class human call. Mirrors ``_SDK_EXPORTED_STATUSES``
 * on the Python side.
 *
 * Usage:
 *     node scripts/generate-statuses.mjs           # write
 *     node scripts/generate-statuses.mjs --check   # CI drift check
 *
 * Scope: parity with the Python allowlist at 11 enums. ``DrugTestStatus``,
 * ``DrugTestResult`` and ``ConsentStatus`` were added 2026-12-17 after
 * gonos#3483 widened their response-schema typings to the enum classes
 * (previously ``str`` with the values in prose, so they never surfaced
 * as named ``components.schemas``). ``DrugTestResult`` carries seven
 * members including the four MRO-flagged outcomes per 49 CFR §40.123(c)
 * — see gonos#3490.
 */

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
export const OPENAPI_PATH = resolve(REPO_ROOT, "openapi.json");
export const OUTPUT_PATH = resolve(REPO_ROOT, "src/statuses.generated.ts");

/**
 * Explicit allowlist. Each entry names an openapi.json
 * ``components.schemas`` key that MUST exist and MUST be a
 * ``{ type: "string", enum: [...] }`` shape. The generator refuses to
 * run if any is missing — a rename server-side surfaces here as a loud
 * failure rather than a silent SDK omission.
 *
 * Grouped roughly by resource for readability — the generator sorts
 * members within each enum (by value) for a stable file layout but
 * preserves this top-level order so an integrator reading the file
 * top-to-bottom sees related statuses adjacent.
 *
 * Exported so the drift test can iterate the same list rather than
 * hardcoding its own copy — a divergence between this list and the
 * test's list would mean the test could pass while an allowlist
 * addition was silently unemitted.
 */
export const EXPORTED_STATUSES = /** @type {const} */ ([
  "CheckStatus",
  "CheckItemStatus",
  "ReportStatus",
  "ReportDisposition",
  "AdverseActionStatus",
  "DisputeStatus",
  "DisputeItemOutcome",
  "ConsentStatus",
  "ConsentSessionStatus",
  "DrugTestStatus",
  "DrugTestResult",
]);

/**
 * @param {Record<string, unknown>} schema
 * @returns {schema is { type: "string"; enum: readonly string[] }}
 */
function isStringEnumSchema(schema) {
  return (
    schema !== null &&
    typeof schema === "object" &&
    schema.type === "string" &&
    Array.isArray(schema.enum) &&
    schema.enum.every((v) => typeof v === "string")
  );
}

export async function collectEnums() {
  const raw = await readFile(OPENAPI_PATH, "utf-8");
  /** @type {{ components?: { schemas?: Record<string, unknown> } }} */
  const spec = JSON.parse(raw);
  const schemas = spec.components?.schemas ?? {};
  /** @type {Array<[string, readonly string[], string | undefined]>} */
  const resolved = [];
  for (const name of EXPORTED_STATUSES) {
    const schema = schemas[name];
    if (schema === undefined) {
      throw new Error(
        `"${name}" is on the SDK status allowlist but missing from openapi.json's ` +
          `components.schemas. If the server renamed it, update EXPORTED_STATUSES ` +
          `in this generator. If it hasn't been exported as a named component schema, ` +
          `that's an openapi contract bug — fix it server-side rather than hand-editing ` +
          `the output here.`,
      );
    }
    if (!isStringEnumSchema(/** @type {Record<string, unknown>} */ (schema))) {
      throw new Error(
        `openapi.json's components.schemas.${name} is not a string enum — the ` +
          `SDK's status vendoring only supports string enums (integrators compare ` +
          `against bare strings on the wire).`,
      );
    }
    const s = /** @type {{ enum: readonly string[]; description?: string }} */ (schema);
    resolved.push([name, s.enum, s.description]);
  }
  return resolved;
}

/**
 * @param {string} name
 * @returns {string}
 */
function toScreamingSnake(name) {
  // ``pre_notice_sent`` → ``PRE_NOTICE_SENT``.
  return name.toUpperCase();
}

/**
 * @param {Array<[string, readonly string[], string | undefined]>} enums
 */
export function render(enums) {
  const parts = [];
  parts.push("// Generated by scripts/generate-statuses.mjs — do not hand-edit.\n");
  parts.push("// Run `npm run generate-statuses` to regenerate.\n");
  parts.push("// `npm run generate-statuses -- --check` gates drift against openapi.json.\n");
  parts.push("//\n");
  parts.push("// Sourced from openapi.json's components.schemas for the enums listed in\n");
  parts.push("// EXPORTED_STATUSES in the generator. Selky's 2026-12-17 integrator\n");
  parts.push("// feedback (DX item J): an integrator writing a `switch` over\n");
  parts.push("// `check.status` (or `report.status`, or `adverse_action.status`) had to\n");
  parts.push("// hand-roll the string literals because the SDK did not expose typed\n");
  parts.push("// lifecycle enums. A new status landed server-side silently misroutes\n");
  parts.push("// integrator branching; this file closes that gap.\n");
  parts.push("\n");

  for (const [idx, [name, values, description]] of enums.entries()) {
    const prefix = idx === 0 ? "" : "\n";
    // Sort members by value for a stable file layout. The openapi
    // ordering is source-order on the server, which can drift under
    // edits; sorting here is a format-stability hack.
    const sorted = [...values].sort();
    const doc = description?.trim();
    parts.push(prefix);
    if (doc) {
      parts.push("/**\n");
      for (const line of doc.split(/\r?\n/)) {
        parts.push(` * ${line}\n`);
      }
      parts.push(" */\n");
    } else {
      parts.push(
        `/** Vendored from openapi.json's components.schemas.${name}. */\n`,
      );
    }
    // Emit both the string union TYPE (opt-in narrowing) and a
    // VALUES const object so ``Object.values(CheckStatus)`` and
    // ``CheckStatus.COMPLETED`` both work. Mirrors the Python
    // ``StrEnum`` affordances as closely as the TS surface allows.
    parts.push(`export const ${name} = {\n`);
    for (const v of sorted) {
      parts.push(`  ${toScreamingSnake(v)}: ${JSON.stringify(v)},\n`);
    }
    parts.push("} as const;\n");
    parts.push(`export type ${name} = (typeof ${name})[keyof typeof ${name}];\n`);
  }

  return parts.join("");
}

async function main() {
  const check = process.argv.includes("--check");
  const enums = await collectEnums();
  const fresh = render(enums);
  if (check) {
    let committed;
    try {
      committed = await readFile(OUTPUT_PATH, "utf-8");
    } catch {
      console.error(
        `${OUTPUT_PATH} is missing; run 'npm run generate-statuses' and commit`,
      );
      process.exit(1);
    }
    if (committed !== fresh) {
      console.error(
        `${OUTPUT_PATH} is stale — run 'npm run generate-statuses' and commit the diff`,
      );
      process.exit(1);
    }
    const total = enums.reduce((n, [, values]) => n + values.length, 0);
    console.log(`${OUTPUT_PATH}: OK (${enums.length} enums, ${total} members)`);
    return;
  }
  await writeFile(OUTPUT_PATH, fresh, "utf-8");
  const total = enums.reduce((n, [, values]) => n + values.length, 0);
  console.log(`wrote ${OUTPUT_PATH} (${enums.length} enums, ${total} members)`);
}

// Guard the side-effecting ``main()`` so importing this module from the
// drift test (vitest) doesn't re-run file I/O or exit the process.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
