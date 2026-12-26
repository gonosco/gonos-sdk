#!/usr/bin/env node
/**
 * Verify the committed ``openapi.json`` matches gonos main's current spec.
 *
 * ADR 0187 (#3432 A4 bullet 3): publishing a stale openapi.json can mask
 * every other contract guard in the SDK — error-code generation, idempotent-
 * op listing, pagination item types, the x-idempotent two-way guard. Three
 * cross-SDK bugs in one session would have been caught by this check: for
 * example the SDK's vendored ``IDEMPOTENT_OPS`` carried 28 entries while
 * gonos main had 26 post-#3497. A byte-level sync verification before
 * ``npm publish`` closes that gap.
 *
 * What this script does:
 *
 *   1. Fetches ``openapi.json`` from gonosco/gonos@main via the GitHub
 *      Contents API with the ``application/vnd.github.v3.raw`` accept
 *      header. The gonos repo is private, so this requires a
 *      ``GONOS_OPENAPI_READ_TOKEN`` env var with read-only Contents access to
 *      gonosco/gonos. Local authenticated GitHub CLI tokens are also accepted.
 *      ``raw.githubusercontent.com``
 *      returns 404 without auth and is not a usable fallback.
 *   2. Byte-compares to the committed ``openapi.json`` at the repo root.
 *   3. Exits 0 on match, 1 on drift with a diff hint.
 *
 * Wired into ``scripts/verify-package.sh`` so a publish attempt against a
 * stale snapshot fails before the tarball is minted. Does NOT block a
 * commit — authors commit a sync PR separately (see e.g. gonos-sdk#134).
 *
 * The check is network-dependent; use ``--offline`` to skip in environments
 * where ``api.github.com`` is unreachable, and record the skip on the
 * SDK's own publish log.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");
const LOCAL_PATH = resolve(REPO_ROOT, "openapi.json");
const UPSTREAM_URL =
  "https://api.github.com/repos/gonosco/gonos/contents/openapi.json?ref=main";

const argv = process.argv.slice(2);
const offline = argv.includes("--offline");

if (offline) {
  console.log("openapi-sync: SKIPPED (--offline)");
  process.exit(0);
}

const githubToken = process.env.GONOS_OPENAPI_READ_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
if (!githubToken) {
  console.error(
    `openapi-sync: GONOS_OPENAPI_READ_TOKEN (or GITHUB_TOKEN/GH_TOKEN) not set — gonos is a ` +
      `private repo so the GitHub Contents API refuses anonymous reads. ` +
      `Provide a credential with read-only Contents access, or pass --offline to skip ` +
      `deliberately (publish log records the skip).`,
  );
  process.exit(1);
}

async function main() {
  const local = await readFile(LOCAL_PATH, "utf8");

  let upstream;
  try {
    const response = await fetch(UPSTREAM_URL, {
      headers: {
        Accept: "application/vnd.github.v3.raw",
        Authorization: `Bearer ${githubToken}`,
        "User-Agent": "gonos-sdk-openapi-sync",
      },
      // Fail fast in CI — don't hang on a flaky mirror.
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      console.error(
        `openapi-sync: FAILED to fetch upstream openapi.json ` +
          `(status ${response.status}). URL: ${UPSTREAM_URL}\n` +
          `If this is a 401/403, the credential may lack Contents read access to ` +
          `gonosco/gonos.`,
      );
      process.exit(1);
    }
    upstream = await response.text();
  } catch (err) {
    console.error(
      `openapi-sync: FAILED to fetch upstream openapi.json: ` +
        `${err instanceof Error ? err.message : String(err)}\n` +
        `URL: ${UPSTREAM_URL}\n` +
        `If this environment cannot reach api.github.com, pass ` +
        `--offline to skip (publish log records the skip).`,
    );
    process.exit(1);
  }

  if (local === upstream) {
    console.log(
      `openapi-sync: OK (committed openapi.json matches gonos main; ` +
        `${local.length} bytes)`,
    );
    process.exit(0);
  }

  // Byte-mismatch — compute a minimal diff hint for the publish operator.
  const localLines = local.split("\n");
  const upstreamLines = upstream.split("\n");
  const maxLines = Math.max(localLines.length, upstreamLines.length);
  let firstDiff = -1;
  for (let i = 0; i < maxLines; i++) {
    if (localLines[i] !== upstreamLines[i]) {
      firstDiff = i;
      break;
    }
  }

  console.error(
    `openapi-sync: DRIFT — committed openapi.json differs from gonos main.\n` +
      `  local:    ${local.length} bytes, ${localLines.length} lines\n` +
      `  upstream: ${upstream.length} bytes, ${upstreamLines.length} lines\n` +
      `  first diff at line ${firstDiff + 1}:\n` +
      `    local:    ${JSON.stringify(localLines[firstDiff]?.slice(0, 120) ?? "<EOF>")}\n` +
      `    upstream: ${JSON.stringify(upstreamLines[firstDiff]?.slice(0, 120) ?? "<EOF>")}\n` +
      `\n` +
      `Resolve by syncing the spec: copy gonos main's openapi.json into this ` +
      `repo, run \`npm run generate\`, commit as a sync PR (precedent: #134).`,
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(
    `openapi-sync: UNEXPECTED ERROR: ` +
      `${err instanceof Error ? err.stack : String(err)}`,
  );
  process.exit(1);
});
