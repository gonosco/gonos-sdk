/**
 * Guard: ``src/statuses.generated.ts`` must match a fresh regeneration from
 * ``openapi.json``'s ``components.schemas``.
 *
 * TypeScript mirror of ``gonos#3477``'s Python test
 * (``tests/test_sdk/test_statuses_generated.py``). Selky's 2026-12-17
 * integrator feedback (DX item J): an integrator writing a switch over
 * ``check.status`` / ``report.status`` / ``adverse_action.status`` had no
 * way to import a typed enum; the switch was hand-rolled against bare
 * strings, and any new status landed server-side silently misroutes
 * branching.
 *
 * Same discipline as ``errors.generated.test.ts`` for the error-codes
 * cutover (``gonos#3065``): a generator + a drift gate + exemplar pins
 * on specific values an integrator was known to branch on.
 *
 * The byte-identity test imports the generator's ``collectEnums`` +
 * ``render`` so a divergence between the allowlist and the committed
 * file cannot pass silently — an earlier draft hardcoded the list and
 * open-coded ``toContain`` substring checks, which let an added bogus
 * enum pass and let ``"expired"`` match ``"resolved_expired"``
 * cross-enum. Routing both sides through the real generator closes
 * both holes.
 *
 * Drift is caught in CI by ``generate-statuses-check`` (invoked in
 * ``.github/workflows/ci.yml`` BEFORE the build regen step) rather
 * than here — ``pretest`` does not run ``generate-statuses`` by
 * design, so the committed file this test reads IS the committed
 * state, not whatever the generator would have overwritten it with.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import {
  EXPORTED_STATUSES,
  OUTPUT_PATH,
  collectEnums,
  render,
} from "../scripts/generate-statuses.mjs";

import {
  AdverseActionStatus,
  CheckStatus,
  DisputeStatus,
  ReportStatus,
} from "../src/statuses.generated.js";

describe("generated status catalogue", () => {
  it("committed file is byte-identical to a fresh render", async () => {
    // Loud + mechanical. Any added member, removed member, renamed
    // enum, reordered allowlist, or stale committed file surfaces here
    // with the full diff region in the assertion output.
    const committed = await readFile(OUTPUT_PATH, "utf-8");
    const fresh = render(await collectEnums());
    expect(committed).toBe(fresh);
  });

  it("every allowlisted enum appears in the committed export surface", async () => {
    // Belt-and-braces on top of the byte-identity assertion — asserts
    // the SEMANTIC property an integrator would notice (import works)
    // rather than the TEXTUAL property above. Catches the case where a
    // future contributor "fixes" the byte diff by reformatting the
    // generator without re-exporting everything.
    const committed = await readFile(OUTPUT_PATH, "utf-8");
    for (const name of EXPORTED_STATUSES) {
      // Match the exact declaration shape — ``.toContain(name)`` alone
      // hits a comment or a header line and passes vacuously.
      expect(committed).toMatch(new RegExp(`\\bexport const ${name} = \\{`));
      expect(committed).toMatch(new RegExp(`\\bexport type ${name} =`));
    }
  });

  it("exposes the exact statuses Selky's feedback named", () => {
    // Pins the SPECIFIC values a hand-rolled switch was comparing against,
    // so a rename server-side (which bumps openapi.json) breaks here as
    // well as in the code path that emits the string. Mirrors the
    // ``test_selky_reported_statuses_are_members`` assertion in the
    // Python test.
    expect(CheckStatus.COMPLETED).toBe("completed");
    expect(ReportStatus.FINAL).toBe("final");
    expect(AdverseActionStatus.PRE_NOTICE_SENT).toBe("pre_notice_sent");
    expect(DisputeStatus.INVESTIGATING).toBe("investigating");
  });

  it("values are plain strings so a server-emitted newer status still deserialises", () => {
    // A server emitting a status newer than the SDK was built against
    // must still parse — the integrator's switch just drops through to
    // the default arm, which an ``exhaustive: never`` check catches at
    // build time. The whole reason the vendored values are string
    // CONSTANTS and the TYPE is a string union (rather than a hard
    // ``Literal``) is to keep deserialisation permissive.
    expect(typeof CheckStatus.COMPLETED).toBe("string");
    expect(typeof ReportStatus.REVIEW_REQUIRED).toBe("string");
  });
});
