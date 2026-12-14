import type {
  IdentitySandboxCreatedResponse,
  IdentitySandboxCreateRequest,
  IdentitySandboxHandoffRedeemedResponse,
  IdentitySandboxHandoffResponse,
  IdentitySandboxReturnURLChallengeResponse,
  IdentitySandboxStatusResponse,
} from "../api-types.js";
import { BaseResource } from "./base.js";

const ROOT = "/sandbox/identity-verifications";

/** Select the API-issued hosted URL to hand to a browser. Treat it as a credential. */
export function getIdentitySandboxHostedUrl(
  handoff: IdentitySandboxHandoffResponse,
  hostedOrigin: string,
): string {
  const origin = new URL(hostedOrigin);
  if (origin.protocol !== "https:" || hostedOrigin !== origin.origin) {
    throw new Error("Identity sandbox hosted origin must be an exact HTTPS origin");
  }

  const raw = handoff.hosted_url;
  if (handoff.environment === "sandbox" && handoff.synthetic === true && raw) {
    try {
      const target = new URL(raw);
      if (
        target.origin === origin.origin &&
        target.href === raw &&
        !target.username &&
        !target.password &&
        target.pathname === "/identity-sandbox/start" &&
        !target.search &&
        /^[A-Za-z0-9_-]{43}$/.test(handoff.token) &&
        target.hash === `#${handoff.token}`
      ) {
        return raw;
      }
    } catch {
      // Never include the hosted URL or grant in an error.
    }
  }
  throw new Error("Identity sandbox returned an invalid hosted handoff");
}

export class IdentitySandboxResource extends BaseResource {
  /** Create or replay a synthetic verification. Supply a persistent UUIDv7 request ID. */
  create(params: IdentitySandboxCreateRequest): Promise<IdentitySandboxCreatedResponse> {
    return this.request({ method: "POST", path: ROOT, body: params });
  }

  /** Read the authoritative result and compare its subject with the original binding. */
  get(verificationId: string): Promise<IdentitySandboxStatusResponse> {
    return this.request({ path: `${ROOT}/${encodeURIComponent(verificationId)}` });
  }

  /** Issue a single-use handoff that replaces any prior grant for this verification. */
  issueHandoff(verificationId: string): Promise<IdentitySandboxHandoffResponse> {
    return this.request({
      method: "POST",
      path: `${ROOT}/${encodeURIComponent(verificationId)}/handoffs`,
    });
  }

  /** Redeem a grant from the server for the local fixture flow. */
  redeemHandoff(
    verificationId: string,
    token: string,
  ): Promise<IdentitySandboxHandoffRedeemedResponse> {
    return this.request({
      method: "POST",
      path: `${ROOT}/${encodeURIComponent(verificationId)}/handoffs/redeem`,
      body: { token },
    });
  }

  /** Issue or renew HTTPS proof for the exact callback. Requires a separate setup key. */
  challengeReturnUrl(returnUrl: string): Promise<IdentitySandboxReturnURLChallengeResponse> {
    return this.request({
      method: "POST",
      path: `${ROOT}/return-url/challenge`,
      body: { return_url: returnUrl },
    });
  }

  /** Register the exact URL after publishing its proof, or complete a renewal. */
  async registerReturnUrl(returnUrl: string): Promise<void> {
    await this.request({
      method: "PUT",
      path: `${ROOT}/return-url`,
      body: { return_url: returnUrl },
    });
  }

  /** Enroll an existing owned receiver with sandbox delivery enabled. */
  async setWebhookEnrollment(endpointId: string, enabled: boolean): Promise<void> {
    await this.request({
      method: "PUT",
      path: `${ROOT}/webhook-endpoints/${encodeURIComponent(endpointId)}`,
      body: { enabled },
    });
  }
}
