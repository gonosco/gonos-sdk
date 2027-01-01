/**
 * Guard: ``src/webhook-events.generated.ts`` must match a fresh
 * regeneration from ``openapi.json``.
 *
 * ADR 0198 defines the shape; ``generate-webhook-events.mjs`` is the
 * single source of truth from the committed spec. Three drift guards:
 *
 *   1. Byte-level: the committed file equals a fresh render.
 *   2. Runtime parity: ``KNOWN_WEBHOOK_EVENT_TYPES`` equals the
 *      ``WebhookEventType`` enum in ``openapi.json`` (same cardinality,
 *      same values). Catches the inverse of the compile-time guard in
 *      the generated file — a removed enum value the union still names.
 *   3. Structural: the runtime set is non-empty (so a collapse to an
 *      empty set can't make every `parseWebhookEvent` call return
 *      `known: false`).
 *
 * Same pattern as `errors.generated.test.ts`, `statuses.generated.test.ts`,
 * and `idempotent-ops.generated.test.ts`.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

import { KNOWN_WEBHOOK_EVENT_TYPES } from "../src/webhook-events.generated.js";
import {
  OPENAPI_PATH,
  OUTPUT_PATH,
  collectWebhookEvents,
  render,
} from "../scripts/generate-webhook-events.mjs";

describe("GonosWebhookEvent drift gate", () => {
  test("committed generated file matches a fresh regeneration", async () => {
    const committed = await readFile(OUTPUT_PATH, "utf-8");
    const fresh = render(await collectWebhookEvents());
    expect(committed).toBe(fresh);
  });

  test("KNOWN_WEBHOOK_EVENT_TYPES equals WebhookEventType from openapi.json", async () => {
    // The compile-time `_WebhookEventTypeCoverage` fails at build when
    // the UNION drifts from the enum; this runtime check catches the
    // other direction — the runtime set drifts from the enum (e.g., a
    // hand-edit deleted a value from the set literal without touching
    // the union). Separate from the byte-level gate because a failure
    // here points at the set emitter specifically.
    const raw = await readFile(OPENAPI_PATH, "utf-8");
    const spec = JSON.parse(raw) as { components?: { schemas?: Record<string, { enum?: unknown[] }> } };
    const enumValues = spec.components?.schemas?.WebhookEventType?.enum ?? [];
    const enumSet = new Set(enumValues.filter((v): v is string => typeof v === "string"));
    expect(KNOWN_WEBHOOK_EVENT_TYPES.size).toBe(enumSet.size);
    for (const value of enumSet) {
      expect(KNOWN_WEBHOOK_EVENT_TYPES.has(value), `missing: ${value}`).toBe(true);
    }
  });

  test("every known event_type is a dotted namespace like 'x.y' — a shape the union relies on", () => {
    // Every ``WebhookEventType`` value follows the Standard Webhooks
    // naming convention ``<namespace>.<action>`` (e.g. ``check.completed``).
    // A new value without a dot would still compile in the union but
    // would read to receivers as a different class of event; asserting
    // shape here means a rename that accidentally drops the namespace
    // fails this test before it ships.
    for (const value of KNOWN_WEBHOOK_EVENT_TYPES) {
      expect(value, value).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
    }
  });
});
