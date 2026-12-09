import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CoopAuthManager, TokenStore } from "../src/auth.js";
import { AppConfigManager } from "../src/config.js";
import { CoopApiClient, parseIncitoDocument } from "../src/coop-client.js";
import type { AppConfiguration } from "../src/types.js";

const MOCK_CONFIG: AppConfiguration = {
  oidc: {
    configuration: {
      issuer: "https://auth.coop.dk",
      authorizationEndpoint: "https://auth.coop.dk/connect/authorize",
      tokenEndpoint: "https://auth.coop.dk/connect/token",
    },
    client: {
      clientId: "client-id",
      redirectUris: ["coop-member://cb"],
    },
  },
  endpoints: {
    promotion: {
      baseUrl: "https://api.coopdk.lobyco.net/promotion", // intentionally no trailing slash
      subscriptionKey: "key-promo",
      auth: {
        audiences: ["promo-aud"],
        scopes: ["offline_access", "legacy-low-security"],
      },
    },
    store: {
      baseUrl: "https://api.coopdk.lobyco.net/store/",
      subscriptionKey: "key-store",
      auth: {
        audiences: ["store-aud"],
        scopes: ["offline_access"],
      },
    },
    leaflet: {
      baseUrl: "https://api.coopdk.lobyco.net/leaflet/",
      subscriptionKey: "key-leaflet",
      auth: {
        audiences: ["leaflet-aud"],
        scopes: ["offline_access"],
      },
    },
  },
};

test("CoopApiClient attaches subscriptionKey, compatibility header, and retries once after 401 refresh", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-mcp-client-"));
  const tokenFile = path.join(tmpDir, "tokens.json");
  const tokenStore = new TokenStore(tokenFile);
  await tokenStore.save({
    accessToken: "stale-access",
    refreshToken: "valid-refresh",
    expiresAt: Date.now() + 3600_000,
    clientId: "client-id",
    scopes: ["offline_access", "legacy-low-security"],
    audiences: ["promo-aud"],
    updatedAt: Date.now(),
  });

  const recorded: Array<{ url: string; method: string; headers: Record<string, string> }> = [];

  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    recorded.push({ url, method: init?.method ?? "GET", headers });

    if (url.endsWith("appconfig/v1/AppConfiguration")) {
      return new Response(JSON.stringify(MOCK_CONFIG), { status: 200 });
    }
    if (url === MOCK_CONFIG.oidc.configuration.tokenEndpoint) {
      return new Response(
        JSON.stringify({ access_token: "fresh-access", expires_in: 3600 }),
        { status: 200 }
      );
    }
    if (url === "https://api.coopdk.lobyco.net/promotion/v2/coupons") {
      if (headers["authorization"] === "Bearer stale-access") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({ coupons: [], activationLimits: null }), {
        status: 200,
      });
    }
    if (url === "https://api.coopdk.lobyco.net/promotion/v2/coupons/c-123/activate") {
      return new Response(
        JSON.stringify({ couponId: "c-123", activationTime: "2026-12-08T10:00:00Z" }),
        { status: 200 }
      );
    }
    if (url === "https://api.coopdk.lobyco.net/store/v3/chains") {
      return new Response(
        JSON.stringify([{ id: "3", name: "SuperBrugsen", rank: 1 }]),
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
  const client = new CoopApiClient({
    configManager,
    authManager,
    fetchImpl: mockFetch,
  });

  const chains = await client.getChains();
  assert.equal(chains[0].name, "SuperBrugsen");
  const chainReq = recorded.find((r) => r.url.endsWith("/store/v3/chains"));
  assert.equal(chainReq?.headers["ocp-apim-subscription-key"], "key-store");
  assert.equal(chainReq?.headers["x-auth-compatibility-mode"], undefined);

  const coupons = await client.getCoupons();
  assert.deepEqual(coupons.coupons, []);

  // Verified trailing slash normalization kept /promotion/v2/coupons and retried after refresh
  const promoReqs = recorded.filter((r) =>
    r.url.endsWith("/promotion/v2/coupons")
  );
  assert.equal(promoReqs.length, 2);
  assert.equal(promoReqs[0].headers["authorization"], "Bearer stale-access");
  assert.equal(promoReqs[0].headers["x-auth-compatibility-mode"], "Platform");
  assert.equal(promoReqs[0].headers["ocp-apim-subscription-key"], "key-promo");
  assert.equal(promoReqs[1].headers["authorization"], "Bearer fresh-access");

  const activated = await client.activateCoupon("c-123");
  assert.equal(activated.couponId, "c-123");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("parseIncitoDocument extracts offers from JSON and HTML and falls back cleanly", () => {
  const incitoJson = JSON.stringify({
    root_view: {
      child_views: [
        {
          id: "v1",
          role: "offer",
          meta: {
            "tjek.offer.v1": {
              id: "off-1",
              heading: "Smør",
              price: 12,
              normalPrice: 28,
            },
          },
        },
      ],
    },
  });
  const jsonOffers = parseIncitoDocument(incitoJson, "application/json");
  assert.equal(jsonOffers.length, 1);
  assert.equal(jsonOffers[0].title, "Smør");
  assert.equal(jsonOffers[0].price, 12);

  const html = `<html><body><div data-role="offer"><h3>Hakket oksekød</h3><span>35 kr.</span></div></body></html>`;
  const htmlOffers = parseIncitoDocument(html, "text/html");
  assert.equal(htmlOffers.length, 1);
  assert.equal(htmlOffers[0].title, "Hakket oksekød");

  const empty = parseIncitoDocument("<html><body>Hello</body></html>", "text/html");
  assert.deepEqual(empty, []);
});

test("fetchIncitoOffers queries Tjek squid-api RPC with api_key and paginates", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coop-mcp-tjek-"));
  const tokenStore = new TokenStore(path.join(tmpDir, "tokens.json"));

  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    if (url === "https://squid-api.tjek.com/v4/rpc/get_offers") {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-api-key"), "TOv5ok");
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        where?: { publication_ids?: string[] };
        page?: { page_size?: number; after_cursor?: string };
      };
      assert.deepEqual(reqBody.where?.publication_ids, ["ASFLxwkV"]);
      assert.equal(reqBody.page?.page_size, 24);
      if (!reqBody.page?.after_cursor) {
        return new Response(
          JSON.stringify({
            page_info: { has_next_page: true, last_cursor: "cur-2" },
            offers: [
              {
                id: "o1",
                name: "Cirkel Kaffe",
                description: "400-500 g.",
                price: 45,
                currency_code: "DKK",
                savings: 15,
                unit_symbol: "gram",
                unit_size: { from: 400, to: 500 },
                validity: { from: "2026-12-09T23:00:00Z", to: "2026-12-16T23:00:00Z" },
                business: { name: "365discount" },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          page_info: { has_next_page: false },
          offers: [
            {
              id: "o2",
              name: "Bananer",
              price: 12,
              currency_code: "DKK",
              savings: 0,
            },
          ],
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
  const client = new CoopApiClient({
    configManager,
    authManager,
    fetchImpl: mockFetch,
  });

  const res = await client.fetchIncitoOffers(
    "https://publication-viewer.tjek.com/v1/embeds/ASFLxwkV?api_key=TOv5ok&preferred_type=incito",
    "ASFLxwkV"
  );
  assert.equal(res.note, undefined);
  assert.equal(res.offers.length, 2);
  assert.deepEqual(res.offers[0], {
    id: "o1",
    title: "Cirkel Kaffe",
    subtitle: "400-500 g.",
    price: 45,
    currency: "DKK",
    savings: "15 DKK",
    unitSize: "400-500 gram",
    validFrom: "2026-12-09T23:00:00Z",
    validTo: "2026-12-16T23:00:00Z",
    businessName: "365discount",
  });
  assert.equal(res.offers[1].title, "Bananer");
  assert.equal(res.offers[1].savings, undefined);

  await fs.rm(tmpDir, { recursive: true, force: true });
});
