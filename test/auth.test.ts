import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeCodeChallenge,
  CoopAuthManager,
  parseAuthorizationCallback,
  TokenStore,
  unwrapCoopMitIdAppLink,
} from "../src/auth.js";
import { AppConfigManager } from "../src/config.js";
import type { AppConfiguration } from "../src/types.js";

const SAMPLE_APP_CONFIG: AppConfiguration = {
  oidc: {
    configuration: {
      issuer: "https://auth.coop.dk",
      authorizationEndpoint: "https://auth.coop.dk/connect/authorize",
      tokenEndpoint: "https://auth.coop.dk/connect/token",
      logoutEndpoint: "https://auth.coop.dk/connect/endsession",
    },
    client: {
      clientId: "coop-android-client",
      redirectUris: ["coop-member://auth/callback"],
    },
  },
  endpoints: {
    promotion: {
      baseUrl: "https://api.coopdk.lobyco.net/promotion/",
      subscriptionKey: "sub-promo",
      auth: {
        audiences: ["https://api.lobyco.net/promotion"],
        scopes: ["offline_access"],
      },
    },
    store: {
      baseUrl: "https://api.coopdk.lobyco.net/store",
      subscriptionKey: "sub-store",
      auth: {
        audiences: ["https://api.lobyco.net/store"],
        scopes: ["offline_access"],
      },
    },
  },
};

test("computeCodeChallenge matches RFC 7636 Appendix B S256 vector", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  assert.equal(computeCodeChallenge(verifier), expected);
});

test("parseAuthorizationCallback parses custom scheme URL, https URL, raw code, and errors", () => {
  const custom = parseAuthorizationCallback(
    "coop-member://auth/callback?code=auth-123&state=st-456"
  );
  assert.deepEqual(custom, { code: "auth-123", state: "st-456" });

  const httpsCb = parseAuthorizationCallback(
    "https://coop.dk/cb?code=code-xyz"
  );
  assert.deepEqual(httpsCb, { code: "code-xyz", state: undefined });

  const raw = parseAuthorizationCallback("raw-code-999");
  assert.deepEqual(raw, { code: "raw-code-999" });

  assert.throws(
    () =>
      parseAuthorizationCallback(
        "coop-member://auth/callback?error=access_denied&error_description=User+cancelled"
      ),
    /COOP login failed \(access_denied\): User cancelled/
  );
});

test("unwrapCoopMitIdAppLink extracts MitID launch and return URLs without touching final code redirects", () => {
  // 1. Exact double-encoded /ui/login/coopdk-login/mit-id?... shape preserving %3D inside login_challenge
  const mitIdIntroUrl =
    "https://idp.coopdk.lobyco.net/ui/login/coopdk-login/mit-id?redirect_url=https:%2F%2Fapp.coop.dk%2Fmitid-authentication%3Furl%3Dhttps%253A%252F%252Fidp.coopdk.lobyco.net%252Fapi%252Fweb%252Fv1%252FSession%253Flogin_challenge%253DJQDCsN2Ycr_test_sQg%25253D%2526metadata%253DCfDJ8M_meta&full_name_masked=Use***";
  const step1 = unwrapCoopMitIdAppLink(mitIdIntroUrl);
  assert.ok(step1);
  assert.equal(step1.kind, "mitid_launch");
  assert.equal(
    step1.nextUrl,
    "https://idp.coopdk.lobyco.net/api/web/v1/Session?login_challenge=JQDCsN2Ycr_test_sQg%3D&metadata=CfDJ8M_meta"
  );

  // 2. Direct app.coop.dk/mitid-authentication?url=...
  const step2 = unwrapCoopMitIdAppLink(
    "https://app.coop.dk/mitid-authentication?url=https%3A%2F%2Fidp.coopdk.lobyco.net%2Fapi%2Fweb%2Fv1%2FSession%3Flogin_challenge%3Dabc%253D"
  );
  assert.ok(step2);
  assert.equal(step2.kind, "mitid_launch");
  assert.equal(
    step2.nextUrl,
    "https://idp.coopdk.lobyco.net/api/web/v1/Session?login_challenge=abc%3D"
  );

  // 3. mitid-result app-link (both https://app.coop.dk/... and coop-member://...)
  const step3Https = unwrapCoopMitIdAppLink(
    "https://app.coop.dk/mitid-result?returnUrl=https%3A%2F%2Fidp.coopdk.lobyco.net%2Foauth2%2Fcallback%3Fcode%3Dnext"
  );
  assert.ok(step3Https);
  assert.equal(step3Https.kind, "mitid_return");
  assert.equal(
    step3Https.nextUrl,
    "https://idp.coopdk.lobyco.net/oauth2/callback?code=next"
  );

  const step3Custom = unwrapCoopMitIdAppLink(
    "coop-member://mitid-result?returnUrl=https%3A%2F%2Fidp.coopdk.lobyco.net%2Ffinish"
  );
  assert.ok(step3Custom);
  assert.equal(step3Custom.kind, "mitid_return");
  assert.equal(step3Custom.nextUrl, "https://idp.coopdk.lobyco.net/finish");

  // 3b. deep-link-confirmation wrapping coop-member://callback/mitid-result?returnUrl=...
  const deepLinkConf = unwrapCoopMitIdAppLink(
    "https://idp.coopdk.lobyco.net/ui/login/coopdk-login/deep-link-confirmation?redirect_url=coop-member:%2F%2Fcallback%2Fmitid-result%3FreturnUrl%3Dhttps%253A%252F%252Fauth.coopdk.lobyco.net%252Foauth2%252Fauth%253Fclient_id%253Dmobile-app%2526login_verifier%253Dtest_verifier%25253D%25253D%2526state%253Dabc"
  );
  assert.ok(deepLinkConf);
  assert.equal(deepLinkConf.kind, "mitid_return");
  assert.equal(
    deepLinkConf.nextUrl,
    "https://auth.coopdk.lobyco.net/oauth2/auth?client_id=mobile-app&login_verifier=test_verifier%3D%3D&state=abc"
  );

  // 4. Final OAuth callback returns null
  assert.equal(
    unwrapCoopMitIdAppLink(
      "https://mobile-app/auth-redirect?code=final-code&state=st1"
    ),
    null
  );
});

test("CoopAuthManager full PKCE login flow, secure 0600 storage, and token refresh", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-mcp-auth-"));
  const tokenFile = path.join(tmpDir, "tokens.json");

  let tokenCalls = 0;
  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("appconfig/v1/AppConfiguration")) {
      // Live AppConfiguration returns a { data: ... } envelope
      return new Response(JSON.stringify({ data: SAMPLE_APP_CONFIG }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === SAMPLE_APP_CONFIG.oidc.configuration.tokenEndpoint) {
      tokenCalls++;
      const body = new URLSearchParams(String(init?.body ?? ""));
      const grantType = body.get("grant_type");
      if (grantType === "authorization_code") {
        assert.equal(body.get("code"), "the-auth-code");
        assert.equal(body.get("client_id"), "coop-android-client");
        assert.equal(body.get("redirect_uri"), "coop-member://auth/callback");
        assert.equal((body.get("code_verifier") ?? "").length, 64);
        return new Response(
          JSON.stringify({
            access_token: "access-token-1",
            refresh_token: "refresh-token-1",
            id_token: "id-token-1",
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      if (grantType === "refresh_token") {
        assert.equal(body.get("refresh_token"), "refresh-token-1");
        assert.equal(body.get("client_id"), "coop-android-client");
        return new Response(
          JSON.stringify({
            access_token: "access-token-2",
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
    }
    return new Response("Not Found", { status: 404 });
  };

  const configManager = new AppConfigManager({ fetchImpl: mockFetch });
  const tokenStore = new TokenStore(tokenFile);
  const authManager = new CoopAuthManager({
    configManager,
    tokenStore,
    fetchImpl: mockFetch,
  });

  const started = await authManager.startLogin();
  const authUrl = new URL(started.authorizationUrl);
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("hideHeader"), "true");
  assert.equal(authUrl.searchParams.get("client_id"), "coop-android-client");
  assert.ok(
    (authUrl.searchParams.get("scope") ?? "").includes("offline_access")
  );
  assert.ok(
    (authUrl.searchParams.get("audience") ?? "").includes(
      "https://api.lobyco.net/promotion"
    )
  );

  const statusAfterLogin = await authManager.completeLogin(
    `coop-member://auth/callback?code=the-auth-code&state=${started.state}`
  );
  assert.equal(statusAfterLogin.authenticated, true);
  assert.equal(statusAfterLogin.hasRefreshToken, true);
  assert.equal(statusAfterLogin.hasPendingLogin, false);

  const stat = await fs.stat(tokenFile);
  assert.equal(stat.mode & 0o777, 0o600);

  const token1 = await authManager.getValidAccessToken(false);
  assert.equal(token1, "access-token-1");

  const token2 = await authManager.getValidAccessToken(true);
  assert.equal(token2, "access-token-2");
  assert.equal(tokenCalls, 2);

  // Preserves original refresh token when server omits rotation
  const stored = await tokenStore.load();
  assert.equal(stored?.refreshToken, "refresh-token-1");

  await fs.rm(tmpDir, { recursive: true, force: true });
});
