#!/usr/bin/env node
/**
 * Strip ``paths`` and ``operations`` from the generated ``src/api.ts``.
 *
 * ADR 0183 (gonos): the TS SDK's public type surface is the named
 * aliases in ``api-types.ts`` plus ``components``. ``paths`` and
 * ``operations`` are dropped — they were 77% of the generated file
 * and no consumer reaches for them.
 *
 * Runs after ``openapi-typescript openapi.json -o src/api.ts`` via
 * the ``generate`` npm script. Idempotent: a second run on an
 * already-stripped file is a no-op.
 *
 * What stays:
 *   - the auto-generated header block
 *   - ``export type webhooks = Record<string, never>;``
 *   - ``export interface components { ... }``
 *   - ``export type $defs = Record<string, never>;``
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_TS = resolve(HERE, "..", "src", "api.ts");

function stripBlock(source, declarationLine) {
  const startIdx = source.indexOf(declarationLine);
  if (startIdx === -1) return { source, stripped: false };
  // Walk forward counting braces starting at the opening `{` on the
  // declaration line.
  const openBraceIdx = source.indexOf("{", startIdx);
  if (openBraceIdx === -1) {
    throw new Error(`strip: no opening brace after '${declarationLine}'`);
  }
  let depth = 1;
  let i = openBraceIdx + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  if (depth !== 0) {
    throw new Error(`strip: unbalanced braces for '${declarationLine}'`);
  }
  // Also swallow the trailing newline so we don't leave a blank line.
  let endIdx = i;
  if (source[endIdx] === "\n") endIdx += 1;
  return {
    source: source.slice(0, startIdx) + source.slice(endIdx),
    stripped: true,
  };
}

function main() {
  const before = readFileSync(API_TS, "utf-8");
  const beforeBytes = Buffer.byteLength(before, "utf-8");

  let source = before;
  const pathsResult = stripBlock(source, "export interface paths {");
  source = pathsResult.source;
  const opsResult = stripBlock(source, "export interface operations {");
  source = opsResult.source;

  if (!pathsResult.stripped && !opsResult.stripped) {
    console.log("strip-paths-operations: already stripped, no-op.");
    return;
  }

  // Sanity: components must survive.
  if (!source.includes("export interface components {")) {
    throw new Error("strip: components block lost — aborting write");
  }

  writeFileSync(API_TS, source, "utf-8");
  const afterBytes = Buffer.byteLength(source, "utf-8");
  const dropped = beforeBytes - afterBytes;
  const pct = ((dropped / beforeBytes) * 100).toFixed(1);
  console.log(
    `strip-paths-operations: ${beforeBytes.toLocaleString()} → ${afterBytes.toLocaleString()} bytes (-${dropped.toLocaleString()} / -${pct}%)`,
  );
  console.log(
    `  paths: ${pathsResult.stripped ? "stripped" : "absent"}, operations: ${opsResult.stripped ? "stripped" : "absent"}`,
  );
}

main();
