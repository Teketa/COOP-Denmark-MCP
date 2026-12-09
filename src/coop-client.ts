import { AuthRequiredError, type CoopAuthManager } from "./auth.js";
import {
  LEGACY_COMPAT_SCOPES,
  type AppConfigManager,
  type FetchLike,
} from "./config.js";
import type {
  ChainModel,
  CouponModel,
  CouponsListResponse,
  LeafletCatalogModel,
  LeafletOfferModel,
  ParsedIncitoOffer,
  StoreModel,
} from "./types.js";

export class CoopApiError extends Error {
  readonly status: number;
  readonly service: string;
  readonly path: string;

  constructor(message: string, status: number, service: string, path: string) {
    super(message);
    this.name = "CoopApiError";
    this.status = status;
    this.service = service;
    this.path = path;
  }
}

export class CoopApiClient {
  private readonly configManager: AppConfigManager;
  private readonly authManager: CoopAuthManager;
  private readonly fetchImpl: FetchLike;
  private chainsCache: { items: ChainModel[]; fetchedAt: number } | null = null;
  private readonly chainsTtlMs = 30 * 60 * 1000;

  constructor(options: {
    configManager: AppConfigManager;
    authManager: CoopAuthManager;
    fetchImpl?: FetchLike;
  }) {
    this.configManager = options.configManager;
    this.authManager = options.authManager;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async requestJson<T>(options: {
    service: string;
    path: string;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string | number | boolean | string[] | undefined>;
    authenticated?: boolean;
    scopes?: string[];
    body?: unknown;
  }): Promise<T> {
    const {
      service,
      path: rawPath,
      method = "GET",
      query,
      authenticated = true,
      scopes,
      body,
    } = options;

    const svcConfig = await this.configManager.getServiceConfig(service);
    const relativePath = rawPath.replace(/^\/+/, "");
    const url = new URL(relativePath, svcConfig.baseUrl);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const entry of value) {
            if (entry !== undefined && entry !== "") {
              url.searchParams.append(key, entry);
            }
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const effectiveScopes = scopes ?? svcConfig.auth?.scopes ?? [];
    const needsCompatHeader = effectiveScopes.some((s) =>
      LEGACY_COMPAT_SCOPES.has(s)
    );

    const buildHeaders = async (forceRefresh: boolean): Promise<Headers> => {
      const headers = new Headers();
      headers.set("Accept", "application/json");
      if (svcConfig.subscriptionKey) {
        headers.set("Ocp-Apim-Subscription-Key", svcConfig.subscriptionKey);
      }
      if (body !== undefined) {
        headers.set("Content-Type", "application/json");
      }
      if (authenticated) {
        const token = await this.authManager.getValidAccessToken(forceRefresh);
        headers.set("Authorization", `Bearer ${token}`);
        if (needsCompatHeader) {
          headers.set("X-Auth-Compatibility-Mode", "Platform");
        }
      }
      return headers;
    };

    const doFetch = async (forceRefresh: boolean): Promise<Response> => {
      const headers = await buildHeaders(forceRefresh);
      return this.fetchImpl(url.toString(), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    };

    let response = await doFetch(false);
    if (response.status === 401 && authenticated) {
      // Retry once after forcing a token refresh when possible
      try {
        response = await doFetch(true);
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          throw err;
        }
      }
    }

    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 300);
      if (response.status === 403 || response.status === 401) {
        try {
          const errJson = JSON.parse(text) as {
            error?: string;
            message?: string;
            requireAnyScope?: string[];
            requireAllScope?: string[];
          };
          if (errJson.error === "insufficient_scope") {
            const needed = [
              ...(errJson.requireAnyScope ?? []),
              ...(errJson.requireAllScope ?? []),
            ].join(", ");
            detail = `insufficient_scope${needed ? ` (requires: ${needed})` : ""}. Please re-authenticate.`;
          } else if (errJson.error === "CredentialsPromptRequired") {
            detail =
              "CredentialsPromptRequired — session needs fresh login via coop_login_start + coop_login_complete.";
          } else if (errJson.message) {
            detail = errJson.message;
          }
        } catch {
          // Keep trimmed raw text
        }
      }
      throw new CoopApiError(
        `COOP API error (${response.status} ${response.statusText}) on ${service}/${relativePath}: ${detail}`,
        response.status,
        service,
        relativePath
      );
    }

    if (!text.trim()) {
      return undefined as T;
    }

    return JSON.parse(text) as T;
  }

  async getChains(forceRefresh = false): Promise<ChainModel[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.chainsCache &&
      now - this.chainsCache.fetchedAt < this.chainsTtlMs
    ) {
      return this.chainsCache.items;
    }

    let chains: ChainModel[];
    try {
      // Unauthenticated GET v3/chains (wt.a)
      chains = await this.requestJson<ChainModel[]>({
        service: "store",
        path: "v3/chains",
        authenticated: false,
      });
    } catch (err) {
      if (
        err instanceof CoopApiError &&
        (err.status === 401 || err.status === 403) &&
        (await this.authManager.hasAnyToken())
      ) {
        chains = await this.requestJson<ChainModel[]>({
          service: "store",
          path: "v3/chains",
          authenticated: true,
        });
      } else {
        throw err;
      }
    }

    this.chainsCache = { items: chains, fetchedAt: now };
    return chains;
  }

  async findStores(params: {
    searchText?: string;
    chainIds?: string[];
    latitude?: number;
    longitude?: number;
    radius?: number;
    ids?: string[];
    includeChainData?: boolean;
  }): Promise<StoreModel[]> {
    const useAuth = await this.authManager.hasAnyToken();
    return this.requestJson<StoreModel[]>({
      service: "store",
      path: "v3/stores",
      authenticated: useAuth,
      query: {
        SearchText: params.searchText,
        chainIds: params.chainIds,
        "GeoCoordinates.Latitude": params.latitude,
        "GeoCoordinates.Longitude": params.longitude,
        "GeoCoordinates.Radius": params.radius,
        Ids: params.ids,
        includeChainData: params.includeChainData ?? true,
      },
    });
  }

  async getChainPreferences(): Promise<string[]> {
    if (!(await this.authManager.hasAnyToken())) {
      return [];
    }
    try {
      const raw = await this.requestJson<unknown>({
        service: "dataplatformApi",
        path: "v1/chain-preferences",
        authenticated: true,
      });
      return extractChainPreferenceIds(raw);
    } catch {
      return [];
    }
  }

  async getCoupons(): Promise<CouponsListResponse> {
    const raw = await this.requestJson<CouponsListResponse | CouponModel[]>({
      service: "promotion",
      path: "v2/coupons",
      authenticated: true,
    });
    if (Array.isArray(raw)) {
      return { coupons: raw, activationLimits: null };
    }
    return {
      coupons: raw?.coupons ?? [],
      activationLimits: raw?.activationLimits ?? null,
    };
  }

  async getCoupon(couponId: string): Promise<CouponModel> {
    return this.requestJson<CouponModel>({
      service: "promotion",
      path: `v2/coupons/${encodeURIComponent(couponId)}`,
      authenticated: true,
    });
  }

  async activateCoupon(couponId: string): Promise<CouponModel> {
    return this.requestJson<CouponModel>({
      service: "promotion",
      path: `v2/coupons/${encodeURIComponent(couponId)}/activate`,
      method: "POST",
      authenticated: true,
    });
  }

  async deactivateCoupon(couponId: string): Promise<CouponModel> {
    return this.requestJson<CouponModel>({
      service: "promotion",
      path: `v2/coupons/${encodeURIComponent(couponId)}/deactivate`,
      method: "POST",
      authenticated: true,
    });
  }

  async getLeafletCatalogs(): Promise<LeafletCatalogModel[]> {
    const hasToken = await this.authManager.hasAnyToken();
    try {
      return await this.requestJson<LeafletCatalogModel[]>({
        service: "leaflet",
        path: "v1/catalogs",
        authenticated: hasToken,
      });
    } catch (err) {
      // Fallback to unauthenticated if token rejected on public leaflet feed
      if (hasToken && err instanceof CoopApiError && (err.status === 401 || err.status === 403)) {
        return await this.requestJson<LeafletCatalogModel[]>({
          service: "leaflet",
          path: "v1/catalogs",
          authenticated: false,
        });
      }
      throw err;
    }
  }

  async getLeafletOffer(
    catalogId: string,
    offerId: string
  ): Promise<LeafletOfferModel> {
    const hasToken = await this.authManager.hasAnyToken();
    return this.requestJson<LeafletOfferModel>({
      service: "leaflet",
      path: `v1/catalogs/${encodeURIComponent(catalogId)}/offer/${encodeURIComponent(offerId)}`,
      authenticated: hasToken,
    });
  }

  async fetchIncitoOffers(
    incitoUrl: string,
    catalogId?: string
  ): Promise<{ offers: ParsedIncitoOffer[]; note?: string }> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(incitoUrl);
    } catch {
      return { offers: [], note: "Invalid incitoUrl." };
    }
    if (parsedUrl.protocol !== "https:") {
      return {
        offers: [],
        note: "Only HTTPS incitoUrl targets are supported.",
      };
    }

    const apiKey = parsedUrl.searchParams.get("api_key")?.trim();
    const embedId = parsedUrl.pathname.match(/\/embeds\/([^/?]+)/)?.[1];
    const pubId = catalogId?.trim() || embedId;
    if (apiKey && pubId) {
      try {
        const rpcOffers = await this.fetchTjekRpcOffers(pubId, apiKey);
        if (rpcOffers.length > 0) {
          return { offers: rpcOffers };
        }
      } catch {
        // Fall through to HTML/JSON document parsing
      }
    }

    try {
      const res = await this.fetchImpl(parsedUrl.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json, text/html",
        },
      });
      if (!res.ok) {
        return {
          offers: [],
          note: `Could not fetch Incito document (HTTP ${res.status}); open incitoUrl/pagedUrl directly.`,
        };
      }
      const contentType = res.headers.get("content-type") ?? "";
      const body = await res.text();
      const offers = parseIncitoDocument(body, contentType);
      if (offers.length === 0) {
        return {
          offers: [],
          note: "Could not extract structured offers automatically; open incitoUrl/pagedUrl directly.",
        };
      }
      return { offers };
    } catch (err) {
      return {
        offers: [],
        note: `Failed to fetch Incito document (${err instanceof Error ? err.message : String(err)}); open incitoUrl/pagedUrl directly.`,
      };
    }
  }

  private async fetchTjekRpcOffers(
    publicationId: string,
    apiKey: string
  ): Promise<ParsedIncitoOffer[]> {
    const allOffers: ParsedIncitoOffer[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 15; page++) {
      const res = await this.fetchImpl(
        "https://squid-api.tjek.com/v4/rpc/get_offers",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Api-Key": apiKey,
          },
          body: JSON.stringify({
            where: { publication_ids: [publicationId] },
            page: {
              page_size: 24,
              ...(cursor ? { after_cursor: cursor } : {}),
            },
          }),
        }
      );

      if (!res.ok) {
        throw new Error(`Tjek RPC returned HTTP ${res.status}`);
      }

      const payload = (await res.json()) as {
        offers?: Array<Record<string, unknown>>;
        page_info?: { has_next_page?: boolean; last_cursor?: string };
      };

      for (const raw of payload.offers ?? []) {
        const normalized = normalizeTjekRpcOffer(raw);
        if (normalized) {
          allOffers.push(normalized);
        }
      }

      if (
        !payload.page_info?.has_next_page ||
        !payload.page_info?.last_cursor
      ) {
        break;
      }
      cursor = payload.page_info.last_cursor;
    }

    return allOffers;
  }
}

function normalizeTjekRpcOffer(
  raw: Record<string, unknown>
): ParsedIncitoOffer | null {
  const title = firstString(raw.name, raw.heading, raw.title);
  if (!title) return null;

  const currency = firstString(raw.currency_code);
  const savingsNum =
    typeof raw.savings === "number" && raw.savings > 0 ? raw.savings : null;
  const savings =
    savingsNum !== null
      ? `${savingsNum}${currency ? ` ${currency}` : ""}`
      : firstString(raw.savings);

  const unitSizeObj =
    raw.unit_size && typeof raw.unit_size === "object"
      ? (raw.unit_size as { from?: number; to?: number })
      : null;
  const unitSymbol = firstString(raw.unit_symbol);
  let unitSize: string | undefined;
  if (unitSizeObj && (unitSizeObj.from !== undefined || unitSizeObj.to !== undefined)) {
    const range =
      unitSizeObj.from !== undefined &&
      unitSizeObj.to !== undefined &&
      unitSizeObj.from !== unitSizeObj.to
        ? `${unitSizeObj.from}-${unitSizeObj.to}`
        : String(unitSizeObj.from ?? unitSizeObj.to);
    unitSize = unitSymbol ? `${range} ${unitSymbol}` : range;
  }

  const validity =
    raw.validity && typeof raw.validity === "object"
      ? (raw.validity as { from?: string; to?: string })
      : null;
  const business =
    raw.business && typeof raw.business === "object"
      ? (raw.business as { name?: string })
      : null;

  return {
    id: firstString(raw.id),
    title,
    subtitle: firstString(raw.description),
    price:
      typeof raw.price === "number" || typeof raw.price === "string"
        ? raw.price
        : undefined,
    currency,
    savings,
    unitSize,
    validFrom: validity?.from,
    validTo: validity?.to,
    businessName: business?.name,
  };
}

function extractChainPreferenceIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const id = obj.chainId ?? obj.id;
      if (typeof id === "string" && id.trim()) {
        out.push(id.trim());
      } else if (typeof id === "number") {
        out.push(String(id));
      }
    }
  }
  return out;
}

export function parseIncitoDocument(
  body: string,
  contentType = ""
): ParsedIncitoOffer[] {
  const offers: ParsedIncitoOffer[] = [];
  const seen = new Set<string>();

  const pushOffer = (offer: ParsedIncitoOffer) => {
    const title = offer.title.trim();
    if (!title) return;
    const key = `${offer.id ?? ""}|${title}|${offer.price ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    offers.push({ ...offer, title });
  };

  const trimmed = body.trim();
  if (
    contentType.includes("application/json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[")
  ) {
    try {
      const json = JSON.parse(trimmed);
      extractOffersFromJsonTree(json, pushOffer);
      return offers;
    } catch {
      // Fall through to HTML parsing
    }
  }

  // Try __NEXT_DATA__ or embedded <script type="application/json">
  const scriptRegex =
    /<script[^>]*(?:id=["']__NEXT_DATA__["']|type=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of body.matchAll(scriptRegex)) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const json = JSON.parse(rawJson);
      extractOffersFromJsonTree(json, pushOffer);
    } catch {
      // Ignore malformed JSON script tags
    }
  }

  // Fallback: look for data-role="offer" HTML blocks with headings/titles
  if (offers.length === 0) {
    const offerBlockRegex =
      /data-role=["']offer["'][^>]*>([\s\S]{0,2000}?)(?=<[^>]*data-role=["']offer["']|$)/gi;
    for (const match of body.matchAll(offerBlockRegex)) {
      const snippet = match[1] ?? "";
      const textParts = snippet
        .replace(/<[^>]+>/g, "\n")
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (textParts.length > 0) {
        pushOffer({
          title: textParts[0],
          subtitle: textParts.slice(1, 3).join(" - ") || undefined,
        });
      }
    }
  }

  return offers;
}

function extractOffersFromJsonTree(
  node: unknown,
  onOffer: (offer: ParsedIncitoOffer) => void
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) {
      extractOffersFromJsonTree(item, onOffer);
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  const meta =
    obj.meta && typeof obj.meta === "object"
      ? (obj.meta as Record<string, unknown>)
      : undefined;
  const tjekOffer =
    (meta?.["tjek.offer.v1"] as Record<string, unknown> | undefined) ??
    (meta?.["offer"] as Record<string, unknown> | undefined);

  if (obj.role === "offer" || tjekOffer) {
    const source = tjekOffer ?? obj;
    const title =
      firstString(source.heading, source.title, obj.heading, obj.title) ??
      findFirstTextInChildren(obj);
    if (title) {
      const priceVal =
        source.price ??
        (source.pricing as Record<string, unknown> | undefined)?.price;
      const normalPriceVal =
        source.normalPrice ??
        source.pre_price ??
        (source.pricing as Record<string, unknown> | undefined)?.pre_price;
      onOffer({
        id: firstString(source.id, source.offerId, obj.id),
        title,
        subtitle: firstString(source.description, source.subtitle),
        price:
          typeof priceVal === "number" || typeof priceVal === "string"
            ? priceVal
            : undefined,
        normalPrice:
          typeof normalPriceVal === "number" ||
          typeof normalPriceVal === "string"
            ? normalPriceVal
            : undefined,
        savings: firstString(source.savings, source.discount),
      });
    }
  }

  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") {
      extractOffersFromJsonTree(value, onOffer);
    }
  }
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function findFirstTextInChildren(obj: Record<string, unknown>): string | undefined {
  const children = obj.child_views;
  if (!Array.isArray(children)) return undefined;
  for (const child of children) {
    if (!child || typeof child !== "object") continue;
    const c = child as Record<string, unknown>;
    if (typeof c.text === "string" && c.text.trim()) {
      return c.text.trim();
    }
    const nested = findFirstTextInChildren(c);
    if (nested) return nested;
  }
  return undefined;
}
