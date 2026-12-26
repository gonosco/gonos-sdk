#!/usr/bin/env bash
#
# Prove the published tarball is actually installable and importable.
#
# Why this exists. `npm run build` and `npm test` both passed on a package
# whose `exports.import` pointed at `dist/index.mjs` — a file `tsc` never
# emits, because the build is a single ESM pass. Every consumer doing
# `import { GonosClient } from "@gonos/sdk"` would have gotten
# ERR_MODULE_NOT_FOUND. Nothing in the repo could see it: the tests import
# from `src/`, so they never resolve through the exports map, and `tsc`
# does not read `exports` at all.
#
# npm versions are immutable. Publishing that manifest would have burned
# the version number on an artifact that cannot be imported, and the only
# fix is a new version. So the check has to run BEFORE publish, against
# the real tarball, from outside the package directory.
#
# What it does: builds, packs, installs the tarball into a scratch project
# with no relationship to this repo, then imports the package by name the
# way a consumer does. Anything the `files` allowlist forgets, or any
# exports-map entry pointing at a file that isn't emitted, fails here.
set -euo pipefail

cd "$(dirname "$0")/.."
PKG_DIR="$(pwd)"

WORK="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK"
  rm -f "$PKG_DIR"/gonos-sdk-*.tgz
}
trap cleanup EXIT

echo "==> Verifying committed openapi.json matches gonos main (ADR 0187)"
# Byte-level sync check. gonos is a private repo so the Contents API
# needs a dedicated read-only Contents token. Pass OPENAPI_SYNC_OFFLINE=1 to skip deliberately
# (e.g. a publish from an environment that can't reach api.github.com);
# the skip is recorded in the publish log.
if [ "${OPENAPI_SYNC_OFFLINE:-}" = "1" ]; then
  node "$PKG_DIR/scripts/verify-openapi-sync.mjs" --offline
else
  node "$PKG_DIR/scripts/verify-openapi-sync.mjs"
fi
# The private repository credential is needed only for the sync probe.
# Do not pass it to npm scripts or consumer dependencies.
unset GONOS_OPENAPI_READ_TOKEN GITHUB_TOKEN GH_TOKEN

echo "==> Building"
npm run build --silent

echo "==> Packing"
TARBALL_NAME="$(npm pack --silent | tail -1)"
TARBALL="$PKG_DIR/$TARBALL_NAME"
test -f "$TARBALL" || { echo "FAIL: npm pack produced no tarball"; exit 1; }

echo "==> Checking the tarball carries what the manifest promises"
CONTENTS="$(tar -tzf "$TARBALL")"
for required in package/package.json package/README.md package/CHANGELOG.md package/LICENSE; do
  grep -qx "$required" <<<"$CONTENTS" || {
    echo "FAIL: $required missing from the tarball — check the 'files' allowlist"
    exit 1
  }
done

VERSION="$(node -p 'require("./package.json").version')"
grep -Fxq "## $VERSION" CHANGELOG.md || {
  echo "FAIL: CHANGELOG.md has no entry for $VERSION"
  exit 1
}

# Every path the manifest points at must exist in the tarball. This is the
# specific defect that shipped: an exports entry naming a file the build
# never produced.
node -e '
  const fs = require("fs");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const refs = new Set();
  const walk = (v) => {
    if (typeof v === "string" && v.startsWith("./")) refs.add(v);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(pkg.exports);
  for (const f of ["main", "types", "module"]) if (pkg[f]) refs.add(pkg[f]);
  const missing = [...refs].filter((p) => !fs.existsSync(p.replace(/^\.\//, "")));
  if (missing.length) {
    console.error("FAIL: manifest references files the build does not emit:");
    missing.forEach((m) => console.error("  " + m));
    process.exit(1);
  }
  console.log("    manifest references " + refs.size + " emitted files, all present");
'

echo "==> Installing the tarball into a scratch consumer"
cd "$WORK"
npm init -y >/dev/null 2>&1
npm install --no-audit --no-fund --silent "$TARBALL" >/dev/null 2>&1

echo "==> Importing by package name, the way a consumer does"
cat > runtime-probe.mjs <<'RUNTIME_PROBE'
  import assert from "node:assert/strict";
  import {
    ApiError,
    EnvironmentMismatchError,
    RequestTimeoutError,
    ErrorCode,
    GonosClient,
    ValidationError,
    verifyWebhookSignature,
  } from "@gonos/sdk";
  for (const [name, v] of Object.entries({ GonosClient, verifyWebhookSignature, ApiError, EnvironmentMismatchError, RequestTimeoutError })) {
    if (typeof v !== "function") {
      console.error(`FAIL: ${name} did not resolve to a function (got ${typeof v})`);
      process.exit(1);
    }
  }
  let requestedUrl;
  let requestBody;
  const client = new GonosClient({
    apiKey: "gn_test_verify",
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      if (init?.method === "POST") {
        requestBody = JSON.parse(init.body);
        if (requestBody.disclosure_version === "v999.0") {
          return Response.json({ error_code: "DISCLOSURE_VERSION_UNKNOWN" }, { status: 422 });
        }
        return Response.json({ disclosure_version: "v2.0" }, { status: 201 });
      }
      return new Response(null, { status: 204 });
    },
  });
  await client.request({ path: "/api/v1/environment" });
  assert.equal(requestedUrl, "https://sandbox-api.gonos.co/api/v1/environment");
  assert.throws(
    () => new GonosClient({ apiKey: "gn_test_verify", baseUrl: "https://api.gonos.co" }),
    EnvironmentMismatchError,
  );
  console.log("    import + sandbox routing + mismatch error OK");
  const consent = {
    candidate_id: "candidate",
    check_id: "check",
    permissible_purpose: "employment",
    disclosure_type: "standalone",
    locale: "en",
  };
  const session = await client.consent.create(consent);
  assert.equal(requestedUrl, "https://sandbox-api.gonos.co/api/v1/consent-sessions");
  assert.deepEqual(requestBody, consent);
  assert.equal(session.disclosure_version, "v2.0");
  await assert.rejects(
    () => client.consent.create({ ...consent, disclosure_version: "v999.0" }),
    (error) => error instanceof ValidationError &&
      error.error_code === ErrorCode.DISCLOSURE_VERSION_UNKNOWN,
  );
  assert.equal(requestBody.disclosure_version, "v999.0");
  console.log("    server-selected disclosure + typed unknown-version error OK");
RUNTIME_PROBE
node runtime-probe.mjs
if [[ "${SDK_VERIFY_DENO:-false}" == "true" ]]; then
  deno run --node-modules-dir=manual runtime-probe.mjs
fi

echo "==> Checking the published types resolve"
cat > tsconfig.json <<'TSCONFIG'
{
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "target": "ES2022",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "files": ["probe.ts"]
}
TSCONFIG
cat > probe.ts <<'PROBE'
import {
  ErrorCode,
  GonosClient,
  type CertificationResponse,
  type DashboardResponse,
  type GonosErrorCode,
  type components,
} from "@gonos/sdk";
const client: GonosClient = new GonosClient({ apiKey: "gn_test_verify" });
void client.consent.create({
  candidate_id: "candidate",
  check_id: "check",
  permissible_purpose: "employment",
  disclosure_type: "standalone",
  locale: "en",
});
const code: GonosErrorCode = ErrorCode.DISCLOSURE_VERSION_UNKNOWN;
void code;
// These are compile-only synthetic fixtures, not authorized check requests.
// This specific call is the one ADR 0182 named as the failure mode when
// paths/operations were stripped via @internal + stripInternal — the
// resolved type collapsed to `never` and `.text` reported "Property 'text'
// does not exist on type 'never'". Keeping the smoke here so a future
// regression reintroduces that failure visibly.
void client.checks.getCertification("employment").then((c: CertificationResponse) => c.text);
void client.checks.create({
  candidate_id: "candidate", permissible_purpose: "employment",
  purpose_certification: true, certification_text_hash: "synthetic-hash",
});
// @ts-expect-error Purpose and certification cannot be inferred.
void client.checks.create({ candidate_id: "candidate" });
// @ts-expect-error Employment requires recorded certification evidence.
void client.checks.create({ candidate_id: "candidate", permissible_purpose: "employment", purpose_certification: true });
type Schemas = components["schemas"];
const adjudications = { items: [], total: 0 } satisfies Schemas["AdjudicationDecisionListResponse"];
const purposes = { items: [], total: 0, total_checks: 0 } satisfies Schemas["PurposeBreakdownResponse"];
const webhooks = { items: [], total: 0 } satisfies Schemas["SandboxWebhookListResponse"];
const trends = { items: [], total: 0 } satisfies Schemas["TrendsResponse"];
// Cover the aliased return types from ADR 0183 — if the strip ever reaches
// too far and drops a component the aliases depend on, these fail here.
const dashboard: DashboardResponse = {} as DashboardResponse;
const timeseries = { items: [], total: 0 } satisfies Awaited<ReturnType<typeof client.analytics.get_timeseries>>;
void [adjudications, purposes, webhooks, trends, dashboard, timeseries];
PROBE
# Resolved under NodeNext rather than the package's own "Bundler" setting:
# consumers get NodeNext, and it is stricter about exports-map correctness.
npm install --no-audit --no-fund --silent typescript@^5.4.0 >/dev/null 2>&1
./node_modules/.bin/tsc -p tsconfig.json || {
  echo "FAIL: published .d.ts does not resolve under NodeNext"
  exit 1
}
echo "    types resolve under NodeNext"

echo
echo "PACKAGE OK — $TARBALL_NAME installs, imports, and type-checks from outside the repo"
