import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AuthRequiredError,
  computeCodeChallenge,
  TokenStore,
} from "../src/auth.js";
import { AppConfigManager } from "../src/config.js";
import { createHttpMcpApp, startTokenKeepAlive } from "../src/http.js";
import { CoopOAuthProvider } from "../src/http-auth.js";

const SECRET_TOKEN = "super-secret-unraid-mcp-token-2026";

async function createMockedHttpServer(tmpDir: string) {
  const tokenFile = path.join(tmpDir, "coop-tokens.json");
  const stateFilePath = path.join(tmpDir, "oauth-state.json");

  const tokenStore = new TokenStore(tokenFile);
  await tokenStore.save({
    accessToken: "mock-coop-token",
    refreshToken: "mock-coop-refresh",
    expiresAt: Date.now() + 3600_000,
    scopes: ["offline_access", "openid", "legacy-low-security"],
    audiences: [],
    updatedAt: Date.now(),
  });

  const mockFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("appconfig/v1/AppConfiguration")) {
      return new Response(
        JSON.stringify({
          data: {
            oidc: {
              configuration: {
                issuer: "https://auth.coopdk.lobyco.net/",
                authorizationEndpoint: "https://auth.coopdk.lobyco.net/oauth2/auth",
                tokenEndpoint: "https://auth.coopdk.lobyco.net/oauth2/token",
              },
              client: {
                clientId: "mobile-app",
                redirectUris: ["https://mobile-app/auth-redirect"],
              },
            },
            endpoints: {
              promotion: { baseUrl: "https://api.coopdk.lobyco.net/promo/" },
              store: { baseUrl: "https://api.coopdk.lobyco.net/store/" },
              leaflet: { baseUrl: "https://api.coopdk.lobyco.net/leaflet/" },
              dataplatformApi: { baseUrl: "https://api.coopdk.lobyco.net/dp/" },
            },
          },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/store/v3/chains")) {
      return new Response(
        JSON.stringify([
          { id: "2", name: "Kvickly", displayOrder: 2 },
          { id: "3", name: "SuperBrugsen", displayOrder: 1 },
          { id: "coop365", name: "365 discount", displayOrder: 4 },
        ]),
        { status: 200 }
      );
    }
    if (url.endsWith("/dp/v1/chain-preferences")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.endsWith("/promo/v2/coupons")) {
      return new Response(
        JSON.stringify({
          coupons: [
            {
              couponId: "p-super-1",
              offerType: "personalOffer",
              chainIds: ["3"],
              validTo: "2027-01-01T00:00:00Z",
              offerContent: { title: "SuperBrugsen Øko Smør" },
            },
            {
              couponId: "m-365-1",
              offerType: "memberOffer",
              chainIds: ["coop365"],
              validTo: "2027-01-01T00:00:00Z",
              offerContent: { title: "365 Havre" },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/leaflet/v1/catalogs")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  // Start ephemeral listener to determine port, then build app with that exact publicUrl
  const preApp = await import("express").then((m) => m.default());
  const probe = preApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => probe.once("listening", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const publicUrl = `http://127.0.0.1:${port}`;
  const { app, mcpResourceUrl } = createHttpMcpApp({
    accessToken: SECRET_TOKEN,
    publicUrl,
    host: "127.0.0.1",
    stateFilePath,
    deps: {
      settings: {
        apiBaseUrl: "https://api.coopdk.lobyco.net/",
        tokenFile,
        preferredChains: ["SuperBrugsen", "365discount"],
      },
      configManager: new AppConfigManager({ fetchImpl: mockFetch }),
      fetchImpl: mockFetch,
    },
  });

  const server = app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));

  return { server, publicUrl, mcpResourceUrl, stateFilePath };
}

test("createHttpMcpApp enforces strong MCP_ACCESS_TOKEN", () => {
  assert.throws(
    () => createHttpMcpApp({ accessToken: "" }),
    /MCP_ACCESS_TOKEN is required/
  );
  assert.throws(
    () => createHttpMcpApp({ accessToken: "too-short" }),
    /at least 16 characters/
  );
});

test("HTTP MCP server supports health, static Bearer auth, and full OAuth 2.1 + PKCE flow", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-mcp-http-"));
  const { server, publicUrl, mcpResourceUrl, stateFilePath } =
    await createMockedHttpServer(tmpDir);

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${publicUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      status: "ok",
      service: "coop-mcp",
    });

    // 2. Unauthenticated /mcp -> 401 with WWW-Authenticate resource_metadata
    const unauthRes = await fetch(mcpResourceUrl.href, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(unauthRes.status, 401);
    const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
    assert.match(wwwAuth, /Bearer/);
    assert.match(wwwAuth, /resource_metadata=/);

    // 3. Invalid Bearer token -> 401
    const badTokenRes = await fetch(mcpResourceUrl.href, {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(badTokenRes.status, 401);

    // 4. Valid static Bearer token -> 200 JSON-RPC tools/list
    const staticToolsRes = await fetch(mcpResourceUrl.href, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(staticToolsRes.status, 200);
    const staticBody = await staticToolsRes.text();
    assert.match(staticBody, /get_discounts/);
    assert.match(staticBody, /activate_personal_offer/);

    // 5. OAuth 2.1 Discovery (RFC 9728 & RFC 8414)
    const prmRes = await fetch(
      `${publicUrl}/.well-known/oauth-protected-resource/mcp`
    );
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    assert.equal(prm.resource, mcpResourceUrl.href);
    assert.equal(prm.authorization_servers[0], `${publicUrl}/`);

    const asMetaRes = await fetch(
      `${publicUrl}/.well-known/oauth-authorization-server`
    );
    assert.equal(asMetaRes.status, 200);
    const asMeta = (await asMetaRes.json()) as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    assert.ok(asMeta.registration_endpoint);
    assert.ok(asMeta.authorization_endpoint);
    assert.ok(asMeta.token_endpoint);

    // 6. Dynamic Client Registration
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Mobile Test",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201);
    const clientInfo = (await regRes.json()) as { client_id: string };
    assert.ok(clientInfo.client_id);

    // 7. Authorization Request (GET /authorize)
    const codeVerifier = "verifier-secret-string-for-pkce-s256-test-1234567890";
    const codeChallenge = computeCodeChallenge(codeVerifier);
    const state = "claude-state-xyz";
    const authPageUrl = new URL(asMeta.authorization_endpoint);
    authPageUrl.searchParams.set("response_type", "code");
    authPageUrl.searchParams.set("client_id", clientInfo.client_id);
    authPageUrl.searchParams.set(
      "redirect_uri",
      "https://claude.ai/api/mcp/auth_callback"
    );
    authPageUrl.searchParams.set("code_challenge", codeChallenge);
    authPageUrl.searchParams.set("code_challenge_method", "S256");
    authPageUrl.searchParams.set("state", state);
    authPageUrl.searchParams.set("resource", mcpResourceUrl.href);

    const authPageRes = await fetch(authPageUrl.toString());
    assert.equal(authPageRes.status, 200);
    const html = await authPageRes.text();
    const match = html.match(/name="auth_request_id" value="([^"]+)"/);
    assert.ok(match?.[1], "Expected hidden auth_request_id in approval HTML");
    const authRequestId = match[1];

    // 8. Wrong token on /authorize/approve -> 401
    const wrongApproveRes = await fetch(`${publicUrl}/authorize/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        auth_request_id: authRequestId,
        action: "approve",
        access_token: "bad-secret",
      }).toString(),
      redirect: "manual",
    });
    assert.equal(wrongApproveRes.status, 401);

    // 9. Correct MCP_ACCESS_TOKEN on /authorize/approve -> 302 redirect with code & state
    const okApproveRes = await fetch(`${publicUrl}/authorize/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        auth_request_id: authRequestId,
        action: "approve",
        access_token: SECRET_TOKEN,
      }).toString(),
      redirect: "manual",
    });
    assert.equal(okApproveRes.status, 302);
    const redirectLocation = okApproveRes.headers.get("location");
    assert.ok(redirectLocation);
    const cbUrl = new URL(redirectLocation);
    assert.equal(cbUrl.searchParams.get("state"), state);
    const authCode = cbUrl.searchParams.get("code");
    assert.ok(authCode);

    // 10. Exchange authorization_code for OAuth tokens
    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: clientInfo.client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_verifier: codeVerifier,
        resource: mcpResourceUrl.href,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const oauthTokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    assert.equal(oauthTokens.token_type, "Bearer");
    assert.ok(oauthTokens.access_token);
    assert.ok(oauthTokens.refresh_token);

    // 11. Call get_discounts on /mcp using OAuth access_token
    const callRes = await fetch(mcpResourceUrl.href, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${oauthTokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_discounts", arguments: {} },
      }),
    });
    assert.equal(callRes.status, 200);
    const callText = await callRes.text();
    assert.match(callText, /SuperBrugsen/);
    assert.match(callText, /SuperBrugsen Øko Smør/);
    assert.match(callText, /365 discount/);

    // 12. Refresh token rotation
    const refreshRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauthTokens.refresh_token,
        client_id: clientInfo.client_id,
        resource: mcpResourceUrl.href,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    assert.ok(refreshed.access_token);
    assert.notEqual(refreshed.access_token, oauthTokens.access_token);

    // 13. Persisted OAuth state survives restart, and secret rotation invalidates old tokens
    const reloadedSameSecret = new CoopOAuthProvider({
      masterAccessToken: SECRET_TOKEN,
      defaultResourceUrl: mcpResourceUrl,
      stateFilePath,
    });
    const verified = await reloadedSameSecret.verifyAccessToken(
      refreshed.access_token
    );
    assert.equal(verified.clientId, clientInfo.client_id);

    const reloadedRotatedSecret = new CoopOAuthProvider({
      masterAccessToken: "rotated-new-secret-token-2027",
      defaultResourceUrl: mcpResourceUrl,
      stateFilePath,
    });
    await assert.rejects(
      () => reloadedRotatedSecret.verifyAccessToken(refreshed.access_token),
      /Invalid or expired access token/
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("startTokenKeepAlive refreshes proactively, logs errors without throwing, and stops cleanly", async () => {
  const logs: string[] = [];
  let behavior: "refreshed" | "auth_error" | "network_error" = "refreshed";

  const fakeAuth = {
    async refreshIfNeeded() {
      if (behavior === "auth_error") {
        throw new AuthRequiredError("invalid_grant");
      }
      if (behavior === "network_error") {
        throw new Error("ECONNRESET");
      }
      return {
        refreshed: true,
        reason: "refreshed" as const,
        status: {
          authenticated: true,
          expiresAt: "2026-12-27T12:00:00.000Z",
          isExpired: false,
          hasRefreshToken: true,
          tokenFile: "/data/tokens.json",
          scopes: ["offline_access"],
          audiences: [],
          hasPendingLogin: false,
        },
      };
    },
  };

  const keepAlive = startTokenKeepAlive(fakeAuth, {
    initialDelayMs: 60_000,
    intervalMs: 60_000,
    log: (msg) => logs.push(msg),
  });

  try {
    const ok = await keepAlive.checkOnce();
    assert.equal(ok?.refreshed, true);
    assert.match(logs[0], /Proactively refreshed COOP access token/);

    behavior = "auth_error";
    const authFail = await keepAlive.checkOnce();
    assert.equal(authFail, null);
    assert.match(logs[1], /requires re-login/);

    behavior = "network_error";
    const netFail = await keepAlive.checkOnce();
    assert.equal(netFail, null);
    assert.match(logs[2], /will retry/);
  } finally {
    keepAlive.stop();
  }

  // Stopped handle becomes a no-op
  const afterStop = await keepAlive.checkOnce();
  assert.equal(afterStop, null);
});
