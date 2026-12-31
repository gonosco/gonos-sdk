import { describe, expect, it } from "vitest";
import { getConsentHostedUrl, GonosError } from "../src/index.js";

// Shape the server actually emits (per the openapi.json example on
// ConsentSessionResponse at gonos main): the token lives in ?token=cs_*,
// pathname is /consent-flow, host is gonos.co or a *.gonos.co subdomain.
const prodUrl = "https://gonos.co/consent-flow?token=cs_live_a1b2c3d4e5f6g7h8i9j0";
const sandboxUrl = "https://sandbox.gonos.co/consent-flow?token=cs_test_11112222333344";

describe("getConsentHostedUrl", () => {
  describe("happy paths", () => {
    it("accepts the production shape", () => {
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
        id: "01971234-abcd",
        status: "pending",
        hosted_url: prodUrl,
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
      const withSlash = "https://gonos.co/consent-flow/?token=cs_live_withslash";
      const url = getConsentHostedUrl(withSlash);
      expect(url.pathname).toBe("/consent-flow/");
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
      const bad = "https://gonos.co:8443/consent-flow?token=cs_live_x";
      expect(() => getConsentHostedUrl(bad)).toThrow(/must not include a port/);
    });

    it("rejects userinfo (basic-auth style credentials in the URL)", () => {
      const bad = "https://u:p@gonos.co/consent-flow?token=cs_live_x";
      expect(() => getConsentHostedUrl(bad)).toThrow(/must not include userinfo/);
    });

    it("rejects a fragment", () => {
      const bad = `${prodUrl}#scroll`;
      expect(() => getConsentHostedUrl(bad)).toThrow(/must not include a URL fragment/);
    });

    it("rejects a non-/consent-flow pathname", () => {
      const bad = "https://gonos.co/consent?token=cs_live_x";
      expect(() => getConsentHostedUrl(bad)).toThrow(/path must be \/consent-flow/);
    });

    it("rejects a sub-path like /en/consent-flow (server config accepts it; helper is stricter by design)", () => {
      // Discussion in code review: the server's config validator accepts any
      // path ending with /consent-flow (so /en/consent-flow would pass server
      // config). We reject that here — nobody uses sub-paths in practice and
      // a tighter helper catches an accidental sub-path redirect the server
      // would otherwise mint quietly.
      const bad = "https://gonos.co/en/consent-flow?token=cs_live_x";
      expect(() => getConsentHostedUrl(bad)).toThrow(/path must be \/consent-flow/);
    });

    it("rejects a URL with no scheme or host (e.g. just a query string)", () => {
      // new URL("?token=foo") throws without a base — the string-input path
      // routes this to "not a parseable URL" rather than silently coercing.
      expect(() => getConsentHostedUrl("?token=foo")).toThrow(/not a parseable URL/);
    });

    it("rejects a host outside gonos.co by default", () => {
      const bad = "https://attacker.example/consent-flow?token=cs_live_x";
      expect(() => getConsentHostedUrl(bad)).toThrow(/neither gonos\.co nor/);
    });

    it("rejects a lookalike that merely CONTAINS gonos.co", () => {
      // endsWith(".gonos.co") catches hostname-suffix checks that would pass
      // a naive includes() — proves the boundary is a label, not a substring.
      const bad = "https://evilgonos.co/consent-flow?token=cs_live_x";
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

    it("preserves the token query parameter", () => {
      const url = getConsentHostedUrl(prodUrl);
      expect(url.searchParams.get("token")).toBe("cs_live_a1b2c3d4e5f6g7h8i9j0");
    });
  });
});
