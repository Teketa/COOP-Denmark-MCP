import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CoopAuthManager, TokenStore } from "../src/auth.js";
import { AppConfigManager } from "../src/config.js";
import { CoopApiClient } from "../src/coop-client.js";
import { createCoopMcpServer } from "../src/server.js";

test("MCP server lists all 14 tools, groups discounts by preferred store, and activates offers", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-mcp-srv-"));
  const tokenStore = new TokenStore(path.join(tmpDir, "tokens.json"));
  await tokenStore.save({
    accessToken: "mock-token",
    refreshToken: "mock-refresh",
    expiresAt: Date.now() + 3600_000,
    scopes: ["offline_access", "openid", "legacy-low-security"],
    audiences: [],
    updatedAt: Date.now(),
  });

  const activatedIds: string[] = [];
  const mockFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("appconfig/v1/AppConfiguration")) {
      return new Response(
        JSON.stringify({
          oidc: {
            configuration: {
              issuer: "https://auth.coop.dk",
              authorizationEndpoint: "https://auth.coop.dk/authorize",
              tokenEndpoint: "https://auth.coop.dk/token",
            },
            client: { clientId: "c1", redirectUris: ["coop-member://cb"] },
          },
          endpoints: {
            promotion: { baseUrl: "https://api.coopdk.lobyco.net/promo/" },
            store: { baseUrl: "https://api.coopdk.lobyco.net/store/" },
            leaflet: { baseUrl: "https://api.coopdk.lobyco.net/leaflet/" },
            dataplatformApi: { baseUrl: "https://api.coopdk.lobyco.net/dp/" },
          },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/store/v3/chains")) {
      return new Response(
        JSON.stringify([
          { id: "2", name: "Kvickly", rank: 1 },
          { id: "3", name: "SuperBrugsen", rank: 2 },
          { id: "coop365", name: "365discount", rank: 4 },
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
              couponId: "p-kvickly",
              offerType: "personalOffer",
              chainIds: ["2"],
              validTo: "2027-01-01T00:00:00Z",
              offerContent: { title: "Kvickly Vin" },
            },
            {
              couponId: "p-super",
              offerType: "personalOffer",
              chainIds: ["3"],
              validTo: "2027-01-01T00:00:00Z",
              offerContent: { title: "SuperBrugsen Ost" },
            },
            {
              couponId: "m-365",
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
      return new Response(
        JSON.stringify([
          {
            id: "cat-365",
            chainId: "coop365",
            label: "365 Avis",
            validTo: "2027-01-01T00:00:00Z",
            incitoUrl: "https://example.com/365",
          },
        ]),
        { status: 200 }
      );
    }
    if (url.endsWith("/promo/v2/coupons/p-super/activate")) {
      activatedIds.push("p-super");
      return new Response(
        JSON.stringify({
          couponId: "p-super",
          offerType: "personalOffer",
          activationTime: "2026-12-08T12:00:00Z",
          chainIds: ["3"],
          offerContent: { title: "SuperBrugsen Ost" },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const configManager = new AppConfigManager({ fetchImpl: mockFetch });
  const authManager = new CoopAuthManager({
    configManager,
    tokenStore,
    fetchImpl: mockFetch,
  });
  const apiClient = new CoopApiClient({
    configManager,
    authManager,
    fetchImpl: mockFetch,
  });

  const server = createCoopMcpServer({
    settings: {
      apiBaseUrl: "https://api.coopdk.lobyco.net/",
      tokenFile: path.join(tmpDir, "tokens.json"),
      preferredChains: ["SuperBrugsen", "365discount"],
    },
    configManager,
    authManager,
    apiClient,
    fetchImpl: mockFetch,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  const toolsList = await client.listTools();
  const toolNames = toolsList.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    "activate_personal_offer",
    "activate_personal_offers_for_store",
    "coop_auth_status",
    "coop_import_token",
    "coop_login_complete",
    "coop_login_start",
    "deactivate_personal_offer",
    "find_stores",
    "get_discounts",
    "get_leaflet_offers",
    "get_leaflets",
    "get_member_offers",
    "get_personal_offers",
    "list_chains",
  ]);

  const discountsRes = await client.callTool({
    name: "get_discounts",
    arguments: {},
  });
  const discountsText = (discountsRes.content as Array<{ text: string }>)[0].text;
  const superIdx = discountsText.indexOf("## SuperBrugsen (3) ★ Preferred");
  const disc365Idx = discountsText.indexOf("## 365discount (coop365) ★ Preferred");
  const kvicklyIdx = discountsText.indexOf("## Kvickly (2)");
  assert.ok(superIdx !== -1 && disc365Idx !== -1 && kvicklyIdx !== -1);
  assert.ok(superIdx < disc365Idx && disc365Idx < kvicklyIdx);

  const actRes = await client.callTool({
    name: "activate_personal_offer",
    arguments: { coupon_id: "p-super" },
  });
  const actText = (actRes.content as Array<{ text: string }>)[0].text;
  assert.match(actText, /Activated 'SuperBrugsen Ost'/);
  assert.deepEqual(activatedIds, ["p-super"]);

  await client.close();
  await server.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});
