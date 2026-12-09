import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  CoopAuthManager,
  TokenStore,
  unwrapCoopMitIdAppLink,
} from "./auth.js";
import {
  AppConfigManager,
  loadRuntimeSettings,
  type FetchLike,
  type RuntimeSettings,
} from "./config.js";
import { CoopApiClient } from "./coop-client.js";
import {
  canonicalizeChainId,
  expandChainIdsForQuery,
  formatDiscountsMarkdown,
  groupAndSortByStore,
  normalizeCoupon,
  resolveChainFilter,
  resolvePreferredChainOrder,
} from "./discounts.js";
import type {
  ChainModel,
  CouponModel,
  DiscountType,
  LeafletCatalogModel,
} from "./types.js";

export interface CoopMcpDependencies {
  settings?: RuntimeSettings;
  configManager?: AppConfigManager;
  authManager?: CoopAuthManager;
  apiClient?: CoopApiClient;
  fetchImpl?: FetchLike;
}

function textResult(text: string, data?: unknown) {
  const payload =
    data !== undefined
      ? `${text}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``
      : text;
  return {
    content: [{ type: "text" as const, text: payload }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

export function createCoopMcpServer(deps: CoopMcpDependencies = {}): McpServer {
  const settings = deps.settings ?? loadRuntimeSettings();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const configManager =
    deps.configManager ??
    new AppConfigManager({
      baseUrl: settings.apiBaseUrl,
      fetchImpl,
    });
  const tokenStore = new TokenStore(settings.tokenFile);
  const authManager =
    deps.authManager ??
    new CoopAuthManager({
      configManager,
      tokenStore,
      fetchImpl,
    });
  const apiClient =
    deps.apiClient ??
    new CoopApiClient({
      configManager,
      authManager,
      fetchImpl,
    });

  const server = new McpServer({
    name: "coop-mcp",
    version: "1.0.0",
  });

  async function resolvePreferredOrder(
    override?: string[],
    chains: ChainModel[] = []
  ): Promise<string[]> {
    if (override && override.length > 0) {
      return override;
    }
    if (settings.preferredChains.length > 0) {
      return settings.preferredChains;
    }
    const apiPrefs = await apiClient.getChainPreferences();
    if (apiPrefs.length > 0) {
      return apiPrefs;
    }
    return chains.length > 0 ? [] : [];
  }

  async function fetchGroupedDiscounts(args: {
    types: DiscountType[];
    chains?: string[];
    preferred_chains?: string[];
    only_activated?: boolean;
    only_unactivated?: boolean;
    search?: string;
    include_expired?: boolean;
  }) {
    const needCoupons =
      args.types.includes("personal") || args.types.includes("member");
    const needLeaflets = args.types.includes("leaflet");

    const [chainsList, couponsRes, leafletsList] = await Promise.all([
      apiClient.getChains(),
      needCoupons
        ? apiClient.getCoupons()
        : Promise.resolve({ coupons: [] as CouponModel[], activationLimits: null }),
      needLeaflets
        ? apiClient.getLeafletCatalogs()
        : Promise.resolve([] as LeafletCatalogModel[]),
    ]);

    const preferredChains = await resolvePreferredOrder(
      args.preferred_chains,
      chainsList
    );

    const grouped = groupAndSortByStore({
      coupons: couponsRes.coupons,
      leaflets: leafletsList,
      chains: chainsList,
      activationLimits: couponsRes.activationLimits ?? null,
      types: args.types,
      filterChains: args.chains,
      preferredChains,
      onlyActivated: args.only_activated,
      onlyUnactivated: args.only_unactivated,
      search: args.search,
      includeExpired: args.include_expired ?? false,
    });

    return grouped;
  }

  // 1. coop_auth_status
  server.registerTool(
    "coop_auth_status",
    {
      description:
        "Check COOP authentication status, token expiry, configured preferred chains, and whether public chain metadata is reachable.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const status = await authManager.getStatus();
        let chainCount: number | null = null;
        let chainNote: string | undefined;
        try {
          const chains = await apiClient.getChains();
          chainCount = chains.length;
        } catch (err) {
          chainNote = err instanceof Error ? err.message : String(err);
        }
        return textResult(
          status.authenticated
            ? `Authenticated with COOP (expiresAt: ${status.expiresAt ?? "unknown"}, expired: ${status.isExpired}, refreshToken: ${status.hasRefreshToken}).`
            : "Not authenticated with COOP. Use coop_login_start or 'npm run login' to sign in.",
          {
            ...status,
            preferredChains: settings.preferredChains,
            availableChainsCount: chainCount,
            ...(chainNote ? { chainFetchNote: chainNote } : {}),
          }
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. coop_login_start
  server.registerTool(
    "coop_login_start",
    {
      description:
        "Start OAuth2 + PKCE login for your COOP account. Returns an authorizationUrl to open in a browser; pass the resulting redirect URL (or code) to coop_login_complete.",
      inputSchema: {
        redirect_uri_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional index into oidc.client.redirectUris (defaults to 0)."),
      },
    },
    async (args) => {
      try {
        const res = await authManager.startLogin({
          redirectUriIndex: args.redirect_uri_index,
        });
        return textResult(
          `${res.instructions}\n\nAuthorization URL:\n${res.authorizationUrl}`,
          res
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. coop_login_complete
  server.registerTool(
    "coop_login_complete",
    {
      description:
        "Complete COOP OAuth2 + PKCE login by exchanging the redirected callback URL (e.g. coop-member://...?code=...&state=...) or raw authorization code for access and refresh tokens.",
      inputSchema: {
        callback_url_or_code: z
          .string()
          .min(1)
          .describe(
            "Full redirect URL copied from browser after COOP login, or the raw authorization 'code' value."
          ),
        state: z
          .string()
          .optional()
          .describe(
            "Optional OAuth state parameter if you only passed the raw code."
          ),
      },
    },
    async (args) => {
      try {
        const mitIdStep = unwrapCoopMitIdAppLink(args.callback_url_or_code);
        if (mitIdStep) {
          return textResult(
            `${mitIdStep.message}\n\n${mitIdStep.nextUrl}`,
            { status: "intermediate_step", ...mitIdStep }
          );
        }
        const status = await authManager.completeLogin(
          args.callback_url_or_code,
          args.state
        );
        return textResult(
          "Successfully logged into COOP and saved encrypted/local tokens (mode 0600).",
          status
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 4. coop_import_token
  server.registerTool(
    "coop_import_token",
    {
      description:
        "Import an existing COOP refresh_token (recommended) or access_token directly into the local token store.",
      inputSchema: {
        refresh_token: z
          .string()
          .optional()
          .describe("OAuth2 refresh_token; will be refreshed immediately."),
        access_token: z
          .string()
          .optional()
          .describe("OAuth2 Bearer access_token."),
      },
    },
    async (args) => {
      try {
        const status = await authManager.importTokens({
          refreshToken: args.refresh_token,
          accessToken: args.access_token,
        });
        return textResult("Tokens imported into COOP local token store.", status);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 5. list_chains
  server.registerTool(
    "list_chains",
    {
      description:
        "List all COOP store chains (e.g. SuperBrugsen, 365discount, Brugsen, Kvickly, Coop.dk) with IDs and rank, highlighting preferred chains.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const chains = await apiClient.getChains();
        const chainMap = new Map(chains.map((c) => [c.id, c]));
        const preferredIds = new Set(
          resolvePreferredChainOrder(settings.preferredChains, chains)
        );
        const sorted = [...chains]
          .sort((a, b) => {
            const aPref = preferredIds.has(a.id);
            const bPref = preferredIds.has(b.id);
            if (aPref !== bPref) return aPref ? -1 : 1;
            return (
              (a.displayOrder ?? a.rank ?? 999) -
              (b.displayOrder ?? b.rank ?? 999)
            );
          })
          .map((c) => {
            const canonicalId = canonicalizeChainId(c.id, chainMap);
            return {
              id: c.id,
              name: c.name,
              rank: c.displayOrder ?? c.rank ?? null,
              isPreferred: preferredIds.has(c.id),
              isAvailableForStoreSelection:
                c.isAvailableForStoreSelection ?? null,
              ...(canonicalId !== c.id ? { mergedInto: canonicalId } : {}),
            };
          });
        return textResult(
          `Found ${sorted.length} COOP chain(s).`,
          sorted
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 6. find_stores
  server.registerTool(
    "find_stores",
    {
      description:
        "Search physical COOP stores by name/city, chain name or ID, or GPS coordinates.",
      inputSchema: {
        search_text: z
          .string()
          .optional()
          .describe("Store name, street, city, or postal code."),
        chains: z
          .array(z.string())
          .optional()
          .describe(
            "Filter by chain names or IDs (e.g. ['SuperBrugsen', '365discount'])."
          ),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        radius_meters: z.number().positive().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const chains = await apiClient.getChains();
        const resolvedFilter = resolveChainFilter(args.chains, chains);
        const stores = await apiClient.findStores({
          searchText: args.search_text,
          chainIds: resolvedFilter
            ? expandChainIdsForQuery(resolvedFilter, chains)
            : undefined,
          latitude: args.latitude,
          longitude: args.longitude,
          radius: args.radius_meters,
          includeChainData: true,
        });
        return textResult(`Found ${stores.length} store(s).`, stores);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 7. get_discounts
  server.registerTool(
    "get_discounts",
    {
      description:
        "Fetch Personlige Tilbud (personal offers), Medlemstilbud (member offers), and Avisen (weekly leaflets) from COOP, grouped and sorted by store/chain.",
      inputSchema: {
        types: z
          .array(z.enum(["personal", "member", "leaflet"]))
          .optional()
          .describe(
            "Discount types to include. Defaults to all three: ['personal', 'member', 'leaflet']."
          ),
        chains: z
          .array(z.string())
          .optional()
          .describe(
            "Optional filter by store chain name or ID (e.g. ['SuperBrugsen', '365discount'])."
          ),
        preferred_chains: z
          .array(z.string())
          .optional()
          .describe(
            "Override store sort priority (defaults to COOP_PREFERRED_CHAINS env var or account chain preferences)."
          ),
        only_unactivated: z
          .boolean()
          .optional()
          .describe("Only include coupons that are not yet activated."),
        only_activated: z
          .boolean()
          .optional()
          .describe("Only include coupons that are already activated."),
        search: z
          .string()
          .optional()
          .describe("Case-insensitive text search on title/description/label."),
        include_expired: z
          .boolean()
          .optional()
          .describe("Include expired coupons/leaflets (default false)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const result = await fetchGroupedDiscounts({
          types: args.types ?? ["personal", "member", "leaflet"],
          chains: args.chains,
          preferred_chains: args.preferred_chains,
          only_activated: args.only_activated,
          only_unactivated: args.only_unactivated,
          search: args.search,
          include_expired: args.include_expired,
        });
        return textResult(formatDiscountsMarkdown(result), result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 8. get_personal_offers
  server.registerTool(
    "get_personal_offers",
    {
      description:
        "Fetch Personlige Tilbud (personal coupons that can be activated) grouped and sorted by store/chain.",
      inputSchema: {
        chains: z.array(z.string()).optional(),
        preferred_chains: z.array(z.string()).optional(),
        only_unactivated: z.boolean().optional(),
        only_activated: z.boolean().optional(),
        search: z.string().optional(),
        include_expired: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const result = await fetchGroupedDiscounts({
          types: ["personal"],
          chains: args.chains,
          preferred_chains: args.preferred_chains,
          only_activated: args.only_activated,
          only_unactivated: args.only_unactivated,
          search: args.search,
          include_expired: args.include_expired,
        });
        return textResult(formatDiscountsMarkdown(result), result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 9. get_member_offers
  server.registerTool(
    "get_member_offers",
    {
      description:
        "Fetch Medlemstilbud (member offers) grouped and sorted by store/chain.",
      inputSchema: {
        chains: z.array(z.string()).optional(),
        preferred_chains: z.array(z.string()).optional(),
        search: z.string().optional(),
        include_expired: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const result = await fetchGroupedDiscounts({
          types: ["member"],
          chains: args.chains,
          preferred_chains: args.preferred_chains,
          search: args.search,
          include_expired: args.include_expired,
        });
        return textResult(formatDiscountsMarkdown(result), result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 10. get_leaflets
  server.registerTool(
    "get_leaflets",
    {
      description:
        "Fetch Avisen (weekly store flyers/catalogs) grouped and sorted by store/chain.",
      inputSchema: {
        chains: z.array(z.string()).optional(),
        preferred_chains: z.array(z.string()).optional(),
        search: z.string().optional(),
        include_expired: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const result = await fetchGroupedDiscounts({
          types: ["leaflet"],
          chains: args.chains,
          preferred_chains: args.preferred_chains,
          search: args.search,
          include_expired: args.include_expired,
        });
        return textResult(formatDiscountsMarkdown(result), result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 11. get_leaflet_offers
  server.registerTool(
    "get_leaflet_offers",
    {
      description:
        "Inspect offers inside a specific Avisen catalog: either fetch a specific offer by offer_id or extract offers from the catalog's Incito flyer URL.",
      inputSchema: {
        catalog_id: z
          .string()
          .min(1)
          .describe("Leaflet catalog ID (from get_leaflets / get_discounts)."),
        offer_id: z
          .string()
          .optional()
          .describe(
            "Optional leaflet offer ID to query v1/catalogs/{catalogId}/offer/{offerId}."
          ),
        search: z
          .string()
          .optional()
          .describe(
            "Optional substring filter applied to extracted Incito offers."
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const [chains, catalogs] = await Promise.all([
          apiClient.getChains(),
          apiClient.getLeafletCatalogs(),
        ]);
        const catalog = catalogs.find((c) => c.id === args.catalog_id);
        const chainName = catalog
          ? chains.find((ch) => ch.id === catalog.chainId)?.name ??
            catalog.chainId
          : null;

        if (args.offer_id) {
          const offer = await apiClient.getLeafletOffer(
            args.catalog_id,
            args.offer_id
          );
          return textResult(
            `Leaflet offer '${offer.heading ?? args.offer_id}' in catalog ${args.catalog_id}:`,
            { catalogId: args.catalog_id, chainName, offer }
          );
        }

        if (!catalog) {
          return textResult(
            `Catalog '${args.catalog_id}' was not found in v1/catalogs.`,
            { availableCatalogIds: catalogs.map((c) => c.id) }
          );
        }

        const viewerUrl = catalog.incitoUrl ?? catalog.pagedUrl;
        if (!viewerUrl) {
          return textResult(
            `Catalog '${catalog.label ?? catalog.id}' (${chainName}) does not have an incitoUrl or pagedUrl.`,
            { catalog, offers: [] }
          );
        }

        const parsed = await apiClient.fetchIncitoOffers(
          viewerUrl,
          catalog.id
        );
        const searchLower = args.search?.trim().toLowerCase() ?? "";
        const filteredOffers = searchLower
          ? parsed.offers.filter((o) =>
              `${o.title} ${o.subtitle ?? ""}`
                .toLowerCase()
                .includes(searchLower)
            )
          : parsed.offers;

        return textResult(
          parsed.note
            ? `${parsed.note}`
            : `Extracted ${filteredOffers.length} offer(s) from '${catalog.label ?? catalog.id}' (${chainName}).`,
          {
            catalogId: catalog.id,
            chainId: catalog.chainId,
            chainName,
            label: catalog.label ?? null,
            validFrom: catalog.validFrom ?? null,
            validTo: catalog.validTo ?? null,
            incitoUrl: catalog.incitoUrl,
            pagedUrl: catalog.pagedUrl ?? null,
            offersCount: filteredOffers.length,
            offers: filteredOffers,
            ...(parsed.note ? { note: parsed.note } : {}),
          }
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 12. activate_personal_offer
  server.registerTool(
    "activate_personal_offer",
    {
      description:
        "Activate a single Personlig Tilbud coupon on your COOP account by coupon_id.",
      inputSchema: {
        coupon_id: z
          .string()
          .min(1)
          .describe("The couponId of the personal offer to activate."),
      },
    },
    async (args) => {
      try {
        const [chains, updated] = await Promise.all([
          apiClient.getChains(),
          apiClient.activateCoupon(args.coupon_id),
        ]);
        const chainMap = new Map(chains.map((c) => [c.id, c]));
        const normalized = normalizeCoupon(updated, chainMap);
        return textResult(
          `Activated '${normalized.title}' (couponId: ${normalized.couponId}, activationTime: ${normalized.activationTime ?? "set"}).`,
          normalized
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 13. deactivate_personal_offer
  server.registerTool(
    "deactivate_personal_offer",
    {
      description:
        "Deactivate an activated Personlig Tilbud coupon on your COOP account by coupon_id.",
      inputSchema: {
        coupon_id: z
          .string()
          .min(1)
          .describe("The couponId of the personal offer to deactivate."),
      },
    },
    async (args) => {
      try {
        const [chains, updated] = await Promise.all([
          apiClient.getChains(),
          apiClient.deactivateCoupon(args.coupon_id),
        ]);
        const chainMap = new Map(chains.map((c) => [c.id, c]));
        const normalized = normalizeCoupon(updated, chainMap);
        return textResult(
          `Deactivated '${normalized.title}' (couponId: ${normalized.couponId}).`,
          normalized
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 14. activate_personal_offers_for_store
  server.registerTool(
    "activate_personal_offers_for_store",
    {
      description:
        "Activate all (or up to max_count) unactivated Personlige Tilbud for specific store chains (e.g. ['SuperBrugsen', '365discount']) or explicit coupon_ids. Supports dry_run preview.",
      inputSchema: {
        chains: z
          .array(z.string())
          .optional()
          .describe(
            "Store chain names or IDs to activate personal offers for (e.g. ['SuperBrugsen', '365discount'])."
          ),
        coupon_ids: z
          .array(z.string())
          .optional()
          .describe("Optional explicit list of couponIds to activate."),
        dry_run: z
          .boolean()
          .optional()
          .describe("Preview matching offers without activating (default false)."),
        max_count: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional maximum number of coupons to activate."),
      },
    },
    async (args) => {
      try {
        const dryRun = args.dry_run ?? false;
        const [chains, couponsRes] = await Promise.all([
          apiClient.getChains(),
          apiClient.getCoupons(),
        ]);
        const chainMap = new Map(chains.map((c) => [c.id, c]));
        const filterChainSet = resolveChainFilter(args.chains, chains);
        const explicitIds = args.coupon_ids
          ? new Set(args.coupon_ids)
          : null;

        if (!filterChainSet && !explicitIds) {
          return errorResult(
            new Error(
              "Provide 'chains' (e.g. ['SuperBrugsen', '365discount']) or 'coupon_ids' so we don't activate unrelated store coupons by mistake."
            )
          );
        }

        const nowMs = Date.now();
        let candidates = couponsRes.coupons
          .map((c) => normalizeCoupon(c, chainMap, nowMs))
          .filter(
            (c) =>
              c.discountType === "personal" &&
              !c.isActivated &&
              !c.isExpired &&
              !c.isRedeemed
          )
          .filter((c) => {
            if (explicitIds && explicitIds.has(c.couponId)) return true;
            if (
              filterChainSet &&
              c.chainIds.some((id) => filterChainSet.has(id))
            ) {
              return true;
            }
            return false;
          });

        if (args.max_count !== undefined) {
          candidates = candidates.slice(0, args.max_count);
        }

        if (dryRun) {
          return textResult(
            `Dry run: ${candidates.length} unactivated personal offer(s) match.`,
            {
              dryRun: true,
              activationLimits: couponsRes.activationLimits ?? null,
              candidates: candidates.map((c) => ({
                couponId: c.couponId,
                title: c.title,
                chains: c.chains,
              })),
            }
          );
        }

        const activated: Array<{ couponId: string; title: string }> = [];
        const failed: Array<{ couponId: string; title: string; error: string }> =
          [];

        for (const candidate of candidates) {
          try {
            await apiClient.activateCoupon(candidate.couponId);
            activated.push({
              couponId: candidate.couponId,
              title: candidate.title,
            });
          } catch (err) {
            failed.push({
              couponId: candidate.couponId,
              title: candidate.title,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return textResult(
          `Activated ${activated.length} personal offer(s)${failed.length > 0 ? `, ${failed.length} failed` : ""}.`,
          {
            dryRun: false,
            activationLimits: couponsRes.activationLimits ?? null,
            activated,
            failed,
          }
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
