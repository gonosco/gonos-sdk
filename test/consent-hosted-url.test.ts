import { describe, expect, it } from "vitest";
import { getConsentHostedUrl, GonosError } from "../src/index.js";

// Per ADR 0216, the server mints the split-identifier form:
//   https://<host>/consent-flow?sid=<session_uuid>#token=<credential>
// `sid` is a rendezvous identifier read at SSR for branding; `token` is the
// access credential and lives in the URL fragment so it never reaches access
// logs or Referer headers. These fixtures mirror the shape
// `src/gonos/services/hosted_urls.py:consent_flow_url` now produces.
const SID = "01971234-abcd-4ef0-8123-456789abcdef";
const SID2 = "7d9fbe68-3c91-4f0a-b12a-0e0a2f1234ab";
const prodUrl = `https://gonos.co/consent-flow?sid=${SID}#token=cs_live_a1b2c3d4e5f6g7h8i9j0`;
const sandboxUrl = `https://sandbox.gonos.co/consent-flow?sid=${SID2}#token=cs_test_11112222333344`;

describe("getConsentHostedUrl", () => {
  describe("happy paths", () => {
    it("accepts the production split-identifier shape", () => {
      const url = getConsentHostedUrl({ hosted_url: prodUrl });
      expect(url.href).toBe(prodUrl);
      expect(url.origin).toBe("https://gonos.co");
    });

    it("accepts a *.gonos.co subdomain (sandbox)", () => {
      const url = getConsentHostedUrl({ hosted_url: sandboxUrl });
      expect(url.hostname).toBe("sandbox.gonos.co");
    });

    it("accepts a raw string in addition to a response object", () => {
      expect(getConsentHostedUrl(prodUrl).href).toBe(prodUrl);
    });

    it("accepts response shapes richer than { hosted_url } (e.g. ConsentSessionResponse)", () => {
      // A realistic response carries many fields; the helper only reads hosted_url.
      const response = {
        id: SID,
        status: "pending",
        hosted_url: prodUrl,
        client_token: "cs_live_a1b2c3d4e5f6g7h8i9j0",
        expired: false,
      };
      expect(getConsentHostedUrl(response).hostname).toBe("gonos.co");
    });

    it("pins the exact origin when options.origin is passed", () => {
      const url = getConsentHostedUrl({ hosted_url: sandboxUrl }, {
        origin: "https://sandbox.gonos.co",
      });
      expect(url.href).toBe(sandboxUrl);
    });

    it("normalizes options.origin: trailing slash is equivalent to no slash", () => {
      // URL.origin strips the path, so "https://gonos.co" and "https://gonos.co/"
      // and "https://gonos.co/arbitrary-path" all produce the same .origin.
      // Pin the behavior so a copy-paste from the browser address bar doesn't
      // accidentally tighten the check.
      expect(getConsentHostedUrl(prodUrl, { origin: "https://gonos.co" }).href).toBe(prodUrl);
      expect(getConsentHostedUrl(prodUrl, { origin: "https://gonos.co/" }).href).toBe(prodUrl);
      expect(getConsentHostedUrl(prodUrl, { origin: "https://gonos.co/anything" }).href).toBe(prodUrl);
    });

    it("accepts a trailing slash on the pathname (server config tolerates it)", () => {
      // `gonos/config.py:_validate_hosted_consent_frontend_url` rstrips a
      // trailing slash before the endsWith check, so a deployment with
      // `HOSTED_CONSENT_FRONTEND_URL=https://gonos.co/consent-flow/` mints
      // URLs whose pathname is `/consent-flow/`. Rejecting them would make
      // the helper stricter than the server — a legitimate URL would 404.
      const withSlash = `https://gonos.co/consent-flow/?sid=${SID}#token=cs_live_withslash`;
      const url = getConsentHostedUrl(withSlash);
      expect(url.pathname).toBe("/consent-flow/");
    });

    it("accepts a URL-encoded token value in the fragment", () => {
      // The server URL-encodes the token on mint (`quote(token, safe='')` in
      // `consent_flow_url`). Real tokens are alphanumeric so this is
      // defensive, but if the token format ever acquires a `+` or `/`, the
      // helper must not choke on the encoded form.
      const encoded = `https://gonos.co/consent-flow?sid=${SID}#token=cs_live_a%2Bb%2Fc`;
      const url = getConsentHostedUrl(encoded);
      expect(url.hash).toBe("#token=cs_live_a%2Bb%2Fc");
    });
  });

  describe("invalid shapes each throw GonosError on the specific violation", () => {
    it("rejects a missing hosted_url", () => {
      expect(() => getConsentHostedUrl({})).toThrow(GonosError);
      expect(() => getConsentHostedUrl({ hosted_url: null })).toThrow(/no hosted_url/);
      expect(() => getConsentHostedUrl({ hosted_url: "" })).toThrow(/no hosted_url/);
    });

    it("rejects an unparseable URL", () => {
      expect(() => getConsentHostedUrl("not a url")).toThrow(/not a parseable URL/);
    });

    it("rejects http: (even if the rest is fine)", () => {
      const bad = prodUrl.replace("https:", "http:");
      expect(() => getConsentHostedUrl(bad)).toThrow(/https: scheme/);
    });

    it("rejects a javascript: scheme", () => {
      expect(() => getConsentHostedUrl("javascript:alert(1)")).toThrow(/https: scheme/);
    });

    it("rejects an explicit port", () => {
      const bad = `https://gonos.co:8443/consent-flow?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/must not include a port/);
    });

    it("rejects userinfo (basic-auth style credentials in the URL)", () => {
      const bad = `https://u:p@gonos.co/consent-flow?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/must not include userinfo/);
    });

    it("rejects the legacy ?token=… query form with an ADR-0216 message", () => {
      // The whole reason this helper exists is to catch a URL shape the
      // server no longer mints before the candidate leaves the redirect.
      // Silent acceptance of a stored pre-ADR-0216 URL would be exactly the
      // kind of "it used to work" defect that fails opaquely at the browser.
      const bad = "https://gonos.co/consent-flow?token=cs_live_a1b2c3d4e5f6";
      expect(() => getConsentHostedUrl(bad)).toThrow(/legacy \?token=/);
      expect(() => getConsentHostedUrl(bad)).toThrow(/ADR 0216/);
    });

    it("rejects a URL missing the ?sid= query parameter", () => {
      const bad = `https://gonos.co/consent-flow#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/missing the required \?sid=/);
    });

    it("rejects a non-UUID ?sid= value", () => {
      const bad = `https://gonos.co/consent-flow?sid=not-a-uuid#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/is not a valid UUID/);
    });

    it("rejects an empty ?sid= value", () => {
      const bad = `https://gonos.co/consent-flow?sid=#token=cs_live_x`;
      // empty sid → the UUID check is the first that fails (URLSearchParams
      // returns "" not null for `?sid=`), message still cites UUID.
      expect(() => getConsentHostedUrl(bad)).toThrow(/is not a valid UUID/);
    });

    it("rejects extra query parameters beyond sid", () => {
      const bad = `https://gonos.co/consent-flow?sid=${SID}&extra=1#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/exactly one parameter/);
    });

    it("rejects a URL missing the #token= fragment", () => {
      const bad = `https://gonos.co/consent-flow?sid=${SID}`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/missing the required #token=/);
    });

    it("rejects a fragment that isn't of the form #token=…", () => {
      const bad = `https://gonos.co/consent-flow?sid=${SID}#scroll`;
      // URLSearchParams parses `scroll` as a param named `scroll` with empty
      // value, so `token` is absent → "fragment must be #token=…".
      expect(() => getConsentHostedUrl(bad)).toThrow(/fragment must be #token=/);
    });

    it("rejects an empty #token= fragment value", () => {
      const bad = `https://gonos.co/consent-flow?sid=${SID}#token=`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/non-empty credential/);
    });

    it("rejects a swapped shape (sid in fragment, token in query)", () => {
      // The legacy-form check fires first; we don't need a separate swap-case
      // rule because "token in query" is the same defect the legacy check
      // names.
      const bad = `https://gonos.co/consent-flow?token=cs_live_x#sid=${SID}`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/legacy \?token=/);
    });

    it("rejects a non-/consent-flow pathname", () => {
      const bad = `https://gonos.co/consent?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/path must be \/consent-flow/);
    });

    it("rejects a sub-path like /en/consent-flow (server config accepts it; helper is stricter by design)", () => {
      // Discussion in the original review: the server's config validator
      // accepts any path ending with /consent-flow (so /en/consent-flow would
      // pass server config). We reject that here — nobody uses sub-paths in
      // practice and a tighter helper catches an accidental sub-path redirect
      // the server would otherwise mint quietly.
      const bad = `https://gonos.co/en/consent-flow?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/path must be \/consent-flow/);
    });

    it("rejects a URL with no scheme or host (e.g. just a query string)", () => {
      // new URL("?token=foo") throws without a base — the string-input path
      // routes this to "not a parseable URL" rather than silently coercing.
      expect(() => getConsentHostedUrl("?token=foo")).toThrow(/not a parseable URL/);
    });

    it("rejects a host outside gonos.co by default", () => {
      const bad = `https://attacker.example/consent-flow?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/neither gonos\.co nor/);
    });

    it("rejects a lookalike that merely CONTAINS gonos.co", () => {
      // endsWith(".gonos.co") catches hostname-suffix checks that would pass
      // a naive includes() — proves the boundary is a label, not a substring.
      const bad = `https://evilgonos.co/consent-flow?sid=${SID}#token=cs_live_x`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/neither gonos\.co nor/);
    });

    it("rejects a sandbox URL when production origin is pinned", () => {
      expect(() =>
        getConsentHostedUrl({ hosted_url: sandboxUrl }, { origin: "https://gonos.co" }),
      ).toThrow(/does not match the pinned origin/);
    });

    it("rejects an unparseable options.origin", () => {
      expect(() =>
        getConsentHostedUrl({ hosted_url: prodUrl }, { origin: "not a url" }),
      ).toThrow(/options\.origin is not a parseable URL/);
    });
  });

  describe("return value shape", () => {
    it("returns a URL whose href is the canonical string for redirect helpers", () => {
      const url = getConsentHostedUrl(prodUrl);
      // Express `res.redirect(url.toString())` + Next.js `NextResponse.redirect(url)`
      // both accept URL — toString() returns the canonical form.
      expect(String(url)).toBe(prodUrl);
      expect(url.href).toBe(prodUrl);
    });

    it("preserves sid in query and token in fragment", () => {
      const url = getConsentHostedUrl(prodUrl);
      expect(url.searchParams.get("sid")).toBe(SID);
      expect(url.hash).toBe("#token=cs_live_a1b2c3d4e5f6g7h8i9j0");
      // The raw fragment is parseable as a URLSearchParams.
      expect(new URLSearchParams(url.hash.slice(1)).get("token")).toBe(
        "cs_live_a1b2c3d4e5f6g7h8i9j0",
      );
    });
  });
});
