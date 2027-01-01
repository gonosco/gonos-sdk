#!/usr/bin/env node
/**
 * Fail-build size regression gate for the published tarball.
 *
 * SDK Excellence A6 (#3435) third checkbox: "establish measured budgets
 * and regression thresholds". Run after ``npm run build`` so the
 * ``dist/`` tree is current.
 *
 * Budgets are set with 15% headroom above the current baseline — enough
 * room for one legitimate addition (a new resource, a new openapi
 * schema) without CI churn, tight enough that the next drop of
 * ``sourceMap: true`` or an accidentally-shipped ``test/`` directory
 * breaks the build. When the headroom is exhausted, the right move is
 * usually a cut (next targets: narrowing ``operations``/``paths`` out
 * of the shipped api.ts type graph) rather than raising the budget.
 *
 * Reports the verdict on stdout and exits non-zero on breach — same
 * shape as ``generate-statuses --check`` so CI treats them
 * identically.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

// Budgets set from the post-ADR-0198 baseline (2027-01-01):
//   packed:     206,798 bytes  →  budget   238,000 (+15%)
//   unpacked:   981,357 bytes  →  budget 1,129,000 (+15%)
//   files:           56        →  budget        60
// ADR 0198 (parseWebhookEvent / gonos-sdk#169) added one generated
// file (src/webhook-events.generated.ts) and expanded webhooks.ts
// with the parser runtime. Net from the prior baseline: packed
// +30,389 B (+17.2%), unpacked +99,958 B (+11.3%), files +8 (the
// one source file plus the api.ts-level type expansions picked up
// by openapi-typescript following the new import graph). Files
// tightened to +4 headroom (from +7) so a further generated file
// forces a fresh deliberate raise rather than coasting.
//
// Prior baseline (2026-12-17, ADR 0183): ADR 0183 strip (paths +
// operations out of the shipped api.ts) cut unpacked from
// 3,058,369 → 881,399 (-71.2%) and packed from 298,190 → 176,409
// (-40.8%).
//
// A drop below the budget is fine — the gate only fails on overshoot.
// Update deliberately with a commit message that names what grew and why.
const BUDGET_PACKED_BYTES = 238_000;
const BUDGET_UNPACKED_BYTES = 1_129_000;
const BUDGET_FILES = 60;

function packDryRun() {
  const result = spawnSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    console.error(result.stderr);
    throw new Error(`npm pack --dry-run exited ${result.status}`);
  }
  const data = JSON.parse(result.stdout);
  return Array.isArray(data) ? data[0] : data;
}

function main() {
  const pkg = packDryRun();
  const packed = pkg.size;
  const unpacked = pkg.unpackedSize;
  const files = pkg.entryCount;

  const breaches = [];
  if (packed > BUDGET_PACKED_BYTES) {
    breaches.push(
      `packed ${packed.toLocaleString()} B > budget ${BUDGET_PACKED_BYTES.toLocaleString()} B ` +
        `(+${(((packed - BUDGET_PACKED_BYTES) / BUDGET_PACKED_BYTES) * 100).toFixed(1)}%)`,
    );
  }
  if (unpacked > BUDGET_UNPACKED_BYTES) {
    breaches.push(
      `unpacked ${unpacked.toLocaleString()} B > budget ${BUDGET_UNPACKED_BYTES.toLocaleString()} B ` +
        `(+${(((unpacked - BUDGET_UNPACKED_BYTES) / BUDGET_UNPACKED_BYTES) * 100).toFixed(1)}%)`,
    );
  }
  if (files > BUDGET_FILES) {
    breaches.push(`files ${files} > budget ${BUDGET_FILES}`);
  }

  const summary =
    `tarball @gonos/sdk ${pkg.version}: ` +
    `packed=${packed.toLocaleString()} B, ` +
    `unpacked=${unpacked.toLocaleString()} B, ` +
    `files=${files}`;

  if (breaches.length > 0) {
    console.error(`SIZE REGRESSION — ${summary}`);
    for (const b of breaches) console.error(`  - ${b}`);
    console.error(
      "\nThe shipped tarball has grown past its budget. Either cut the diff " +
        "that caused it, or raise the budget in scripts/check-tarball-size.mjs " +
        "with a commit message explaining what grew and why.",
    );
    process.exit(1);
  }

  console.log(`${summary} — OK`);
  console.log(
    `budgets: packed<=${BUDGET_PACKED_BYTES.toLocaleString()}, ` +
      `unpacked<=${BUDGET_UNPACKED_BYTES.toLocaleString()}, ` +
      `files<=${BUDGET_FILES}`,
  );
}

main();
