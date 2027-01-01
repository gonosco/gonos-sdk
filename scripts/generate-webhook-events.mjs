#!/usr/bin/env node
/**
 * Generate ``src/webhook-events.generated.ts`` from ``openapi.json``.
 *
 * ADR 0198 (gonos-repo) names the shape: a discriminated union
 * keyed on ``event_type`` over every ``WebhookEventType`` enum value,
 * so ``parseWebhookEvent``'s caller gets compile-time exhaustiveness
 * on a receiver's ``switch``. This generator reads the two spec
 * inputs — the enum and the per-event ``*Payload`` schemas — and
 * emits:
 *
 *   - ``GonosWebhookEvent`` — discriminated union, one arm per enum
 *     value (``known: true``) plus a forward-compat arm
 *     (``known: false``). Matches ADR 0198 option E: a 0.X SDK keeps
 *     working against a 0.Y server that adds a new event.
 *   - ``KNOWN_WEBHOOK_EVENT_TYPES`` — the runtime set
 *     ``parseWebhookEvent`` branches on to set ``known``.
 *   - ``_WebhookEventTypeCoverage`` — a compile-time conditional
 *     that fails to type-check when the enum and the union drift
 *     (e.g., a new enum value ships and this file wasn't regenned).
 *
 * Why the enum-to-payload mapping is spec-derived, not hand-kept.
 * Each ``*Payload`` schema in ``openapi.json`` carries its
 * ``event_type`` field as a const (openapi-typescript renders the
 * Pydantic ``Field(default=WebhookEventType.X.value)`` into
 * ``event_type: 'x'`` in ``api.ts``). A mechanical walk reads that
 * const, so a Payload renamed server-side propagates here on the
 * next ``npm run generate``.
 *
 * Cardinality note. Not every ``WebhookEventType`` value has a
 * typed ``*Payload`` schema in the committed ``openapi.json`` — at
 * last measurement 58 enum values paired with 30 typed Payloads.
 * The remaining arms still carry ``known: true`` (the SDK knows the
 * event exists) but widen ``payload`` to ``Record<string, unknown>``.
 * That keeps ``known`` faithful to "this event_type is in the
 * platform catalog" rather than conflating it with "we have a
 * typed payload for it", so a caller narrowing ``event.known ===
 * true`` still gets a complete exhaustive list — the absence of a
 * typed payload is a typing signal on the payload field, not on
 * the event discriminant.
 *
 * Shared-discriminator handling. ADR 0198 flagged the case where
 * two Payload classes default to the same ``event_type`` (e.g.
 * ``AdverseActionCreatedPayload`` and
 * ``AdverseActionPreNoticeSentPayload`` both mapped to
 * ``adverse_action.created`` on the Python side). The pruned
 * public ``openapi.json`` surfaces only one Payload per event_type
 * today; if a second one appears in future specs this script exits
 * non-zero with an explicit diagnostic so the codegen PR decides
 * the policy (pick one, union the two, add a second discriminant)
 * rather than silently dropping an arm.
 *
 * Usage:
 *     node scripts/generate-webhook-events.mjs           # write
 *     node scripts/generate-webhook-events.mjs --check   # CI drift check
 */

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
export const OPENAPI_PATH = resolve(REPO_ROOT, "openapi.json");
export const OUTPUT_PATH = resolve(
  REPO_ROOT,
  "src/webhook-events.generated.ts",
);

/**
 * Walk ``openapi.json`` and return ``{eventTypes, payloadsByEvent}``.
 *
 * ``eventTypes`` — sorted list of every ``WebhookEventType`` enum value.
 * ``payloadsByEvent`` — ``Map<eventTypeValue, payloadSchemaName>``
 *   covering only the events that carry a typed payload schema.
 *
 * Exits non-zero (after collecting every case) when two or more
 * Payload schemas claim the same ``event_type`` const.
 */
export async function collectWebhookEvents() {
  const raw = await readFile(OPENAPI_PATH, "utf-8");
  /** @type {{ components?: { schemas?: Record<string, unknown> } }} */
  const spec = JSON.parse(raw);
  const schemas = spec.components?.schemas ?? {};

  const enumSchema = /** @type {{ enum?: unknown[] }} */ (
    schemas["WebhookEventType"] ?? {}
  );
  if (!Array.isArray(enumSchema.enum) || enumSchema.enum.length === 0) {
    throw new Error(
      "openapi.json has no WebhookEventType enum — spec is malformed or stripped",
    );
  }
  const eventTypes = [...enumSchema.enum]
    .filter((value) => typeof value === "string")
    .sort();

  /** @type {Map<string, string[]>} */
  const collisions = new Map();
  /** @type {Map<string, string>} */
  const payloadsByEvent = new Map();
  const payloadNames = Object.keys(schemas)
    .filter((name) => name.endsWith("Payload"))
    .sort();
  for (const name of payloadNames) {
    const schema = /** @type {{ properties?: Record<string, unknown> }} */ (
      schemas[name] ?? {}
    );
    const eventTypeField = /** @type {{ const?: unknown; default?: unknown } | undefined} */ (
      schema.properties?.event_type
    );
    if (!eventTypeField) continue;
    const value = eventTypeField.const ?? eventTypeField.default;
    if (typeof value !== "string") continue;
    const existing = payloadsByEvent.get(value);
    if (existing !== undefined) {
      const list = collisions.get(value) ?? [existing];
      list.push(name);
      collisions.set(value, list);
      continue;
    }
    payloadsByEvent.set(value, name);
  }

  if (collisions.size > 0) {
    const diag = [...collisions.entries()]
      .map(([event, names]) => `  ${event}: ${names.join(", ")}`)
      .join("\n");
    throw new Error(
      `openapi.json has ${collisions.size} event_type value(s) claimed by ` +
        `multiple *Payload schemas. ADR 0198 flags this as a policy question ` +
        `(pick one, union the two, add a second discriminant); choose and ` +
        `extend this generator before the union can emit:\n${diag}`,
    );
  }

  return { eventTypes, payloadsByEvent };
}

/**
 * Render the generated file. Pure function over ``collectWebhookEvents``'s
 * result so the unit test can feed hand-built inputs without touching
 * the real spec.
 *
 * @param {{ eventTypes: string[]; payloadsByEvent: Map<string, string> }} input
 */
export function render({ eventTypes, payloadsByEvent }) {
  const parts = [];
  parts.push("// Generated by scripts/generate-webhook-events.mjs — do not hand-edit.\n");
  parts.push("// Run `npm run generate-webhook-events` to regenerate.\n");
  parts.push("// `npm run generate-webhook-events -- --check` gates drift against openapi.json.\n");
  parts.push("//\n");
  parts.push("// ADR 0198 (gonos repo) defines this union. Each arm pairs an event_type\n");
  parts.push("// discriminant with its `*Payload` schema; events that have no typed Payload\n");
  parts.push("// in openapi.json carry `payload: Record<string, unknown>` (still `known:\n");
  parts.push("// true` — the discriminant is in the platform catalog). The forward-compat\n");
  parts.push("// arm (`known: false`) keeps a 0.X SDK working against a 0.Y server that\n");
  parts.push("// adds a new event (Standard Webhooks receiver-policies guidance).\n");
  parts.push("//\n");
  parts.push("// To add or remove an event from this union:\n");
  parts.push("//   1. Add or remove the value on `WebhookEventType` in the gonos repo\n");
  parts.push("//      (`src/gonos/core/enums.py`), and (if typed) its `*Payload` schema\n");
  parts.push("//      under `src/gonos/schemas/webhook_payloads/`.\n");
  parts.push("//   2. Cut a new gonos release which syncs openapi.json here.\n");
  parts.push("//   3. Regenerate this file with `npm run generate-webhook-events`.\n");
  parts.push("//   4. Commit the diff. The drift test refuses any commit where the\n");
  parts.push("//      committed union and a fresh regeneration disagree, and the compile-\n");
  parts.push("//      time `_WebhookEventTypeCoverage` fails the build when the enum and\n");
  parts.push("//      the union drift.\n");
  parts.push("\n");
  parts.push('import type { components } from "./api.js";\n');
  parts.push("\n");
  parts.push("type Schemas = components[\"schemas\"];\n");
  parts.push("\n");
  parts.push("/** Common envelope fields. `event_id` is the Standard Webhooks `webhook-id`\n");
  parts.push(" *  header value — `parseWebhookEvent` sources it there because no `*Payload`\n");
  parts.push(" *  schema declares an `event_id` property. Reading it post-signature-verify\n");
  parts.push(" *  is safe: the signature covers that header. */\n");
  parts.push("interface WebhookEventEnvelope {\n");
  parts.push("  event_id: string;\n");
  parts.push("}\n");
  parts.push("\n");

  // Emit each arm in enum-sorted order so diffs are minimal on additions.
  parts.push("/** Discriminated union over every `WebhookEventType` value, plus a forward-\n");
  parts.push(" *  compat arm for events not yet known to this SDK version. Narrow on\n");
  parts.push(" *  `event.known === true` for strict exhaustiveness, or on `event.event_type`\n");
  parts.push(" *  to pick an arm. */\n");
  parts.push("export type GonosWebhookEvent =\n");
  const armLines = [];
  for (const value of eventTypes) {
    const payloadName = payloadsByEvent.get(value);
    const payloadType = payloadName
      ? `Schemas[${JSON.stringify(payloadName)}]`
      : "Record<string, unknown>";
    armLines.push(
      `  | (WebhookEventEnvelope & { event_type: ${JSON.stringify(value)}; payload: ${payloadType}; known: true })`,
    );
  }
  // Forward-compat arm last.
  armLines.push(
    "  | (WebhookEventEnvelope & { event_type: string; payload: unknown; known: false })",
  );
  parts.push(armLines.join("\n"));
  parts.push(";\n");
  parts.push("\n");

  // Runtime set.
  parts.push("/** Event-type strings this SDK version knows about. `parseWebhookEvent`\n");
  parts.push(" *  checks membership to set `known: true | false`; a caller can also read it\n");
  parts.push(" *  directly for compatibility probes (e.g. to warn on a receiver registering\n");
  parts.push(" *  for an event this SDK doesn't type yet). */\n");
  parts.push("export const KNOWN_WEBHOOK_EVENT_TYPES: ReadonlySet<string> = new Set([\n");
  for (const value of eventTypes) {
    parts.push(`  ${JSON.stringify(value)},\n`);
  }
  parts.push("]);\n");
  parts.push("\n");

  // Compile-time coverage check.
  parts.push("/** Compile-time drift guard. If a new `WebhookEventType` value is added to\n");
  parts.push(" *  openapi.json but this file isn't regenerated, the value appears in\n");
  parts.push(" *  `Schemas['WebhookEventType']` but not in `_KnownEventTypes`; `_Missing`\n");
  parts.push(" *  resolves to that value instead of `never`, and `_WebhookEventTypeCoverage`\n");
  parts.push(" *  fails to type-check. Removes stay caught in the inverse direction by the\n");
  parts.push(" *  runtime drift test. */\n");
  parts.push("type _KnownEventTypes = Extract<GonosWebhookEvent, { known: true }>[\"event_type\"];\n");
  parts.push("type _Missing = Exclude<Schemas[\"WebhookEventType\"], _KnownEventTypes>;\n");
  parts.push("type _Extra = Exclude<_KnownEventTypes, Schemas[\"WebhookEventType\"]>;\n");
  parts.push("// eslint-disable-next-line @typescript-eslint/no-unused-vars\n");
  parts.push("type _WebhookEventTypeCoverage = [_Missing, _Extra] extends [never, never]\n");
  parts.push("  ? true\n");
  parts.push("  : {\n");
  parts.push("      readonly __error: \"GonosWebhookEvent is out of sync with WebhookEventType — run `npm run generate-webhook-events`\";\n");
  parts.push("      readonly __missing_from_union: _Missing;\n");
  parts.push("      readonly __extra_in_union: _Extra;\n");
  parts.push("    };\n");

  return parts.join("");
}

async function main() {
  const check = process.argv.includes("--check");
  const data = await collectWebhookEvents();
  const fresh = render(data);
  if (check) {
    let committed;
    try {
      committed = await readFile(OUTPUT_PATH, "utf-8");
    } catch {
      console.error(
        `${OUTPUT_PATH} is missing; run 'npm run generate-webhook-events' and commit`,
      );
      process.exit(1);
    }
    if (committed !== fresh) {
      console.error(
        `${OUTPUT_PATH} is stale — run 'npm run generate-webhook-events' and commit the diff`,
      );
      process.exit(1);
    }
    console.log(
      `${OUTPUT_PATH}: OK (${data.eventTypes.length} events, ${data.payloadsByEvent.size} typed payloads)`,
    );
    return;
  }
  await writeFile(OUTPUT_PATH, fresh, "utf-8");
  console.log(
    `wrote ${OUTPUT_PATH} (${data.eventTypes.length} events, ${data.payloadsByEvent.size} typed payloads)`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
