import type {
  ChainModel,
  ChainRef,
  CouponModel,
  DiscountType,
  GroupedDiscountsResponse,
  LeafletCatalogModel,
  NormalizedCoupon,
  NormalizedLeaflet,
  StoreDiscountGroup,
} from "./types.js";

export const GENERAL_CHAIN_ID = "general";
export const GENERAL_CHAIN_NAME = "Alle Coop-butikker";

const KNOWN_CHAIN_ALIASES: Record<string, string[]> = {
  coop365: ["365discount", "365", "coop365discount"],
  "365discount": ["coop365", "365", "coop365discount"],
};

const LEGACY_CHAIN_ID_MAP: Record<string, string> = {
  "8": "coop365",
};

export function canonicalizeChainId(
  chainId: string,
  chainMap: Map<string, ChainModel>
): string {
  const mapped = LEGACY_CHAIN_ID_MAP[chainId];
  return mapped && chainMap.has(mapped) ? mapped : chainId;
}

export function expandChainIdsForQuery(
  canonicalIds: Iterable<string>,
  allChains: ChainModel[]
): string[] {
  const chainIdsInCatalog = new Set(allChains.map((c) => c.id));
  const expanded = new Set<string>();
  for (const id of canonicalIds) {
    if (!id) continue;
    expanded.add(id);
    for (const [legacyId, targetId] of Object.entries(LEGACY_CHAIN_ID_MAP)) {
      if (targetId === id && chainIdsInCatalog.has(legacyId)) {
        expanded.add(legacyId);
      }
    }
  }
  return [...expanded];
}

function getChainSortRank(chain: ChainModel): number | null {
  return chain.displayOrder ?? chain.rank ?? null;
}

export function normalizeAliasKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9æøå]/g, "");
}

export function buildChainAliasIndex(
  chains: ChainModel[]
): Map<string, ChainModel> {
  const index = new Map<string, ChainModel>();
  for (const chain of chains) {
    index.set(normalizeAliasKey(chain.id), chain);
    index.set(normalizeAliasKey(chain.name), chain);
  }
  for (const chain of chains) {
    const extras = KNOWN_CHAIN_ALIASES[normalizeAliasKey(chain.id)] ?? [];
    for (const alias of extras) {
      const key = normalizeAliasKey(alias);
      if (!index.has(key)) index.set(key, chain);
    }
    const nameExtras = KNOWN_CHAIN_ALIASES[normalizeAliasKey(chain.name)] ?? [];
    for (const alias of nameExtras) {
      const key = normalizeAliasKey(alias);
      if (!index.has(key)) index.set(key, chain);
    }
  }
  return index;
}

export function resolveChainToken(
  token: string,
  allChains: ChainModel[],
  aliasIndex = buildChainAliasIndex(allChains)
): ChainModel | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  const canonicalizeChain = (match: ChainModel): ChainModel => {
    const mapped = LEGACY_CHAIN_ID_MAP[match.id];
    if (!mapped) return match;
    return allChains.find((c) => c.id === mapped) ?? match;
  };

  // Exact ID match first
  const exactId = allChains.find((c) => c.id === trimmed);
  if (exactId) return canonicalizeChain(exactId);

  const normalized = normalizeAliasKey(trimmed);
  const direct = aliasIndex.get(normalized);
  if (direct) return canonicalizeChain(direct);

  // Check reverse known aliases
  for (const [key, aliases] of Object.entries(KNOWN_CHAIN_ALIASES)) {
    if (key === normalized || aliases.includes(normalized)) {
      const candidate =
        aliasIndex.get(key) ??
        aliases.map((a) => aliasIndex.get(a)).find(Boolean);
      if (candidate) return canonicalizeChain(candidate);
    }
  }

  // Substring match fallback if unique
  const partialMatches = allChains.filter((c) =>
    normalizeAliasKey(c.name).includes(normalized)
  );
  if (partialMatches.length === 1) {
    return canonicalizeChain(partialMatches[0]);
  }

  return null;
}

export function resolveChainFilter(
  requestedChains: string[] | undefined,
  allChains: ChainModel[]
): Set<string> | null {
  if (!requestedChains || requestedChains.length === 0) {
    return null;
  }

  const aliasIndex = buildChainAliasIndex(allChains);
  const resolved = new Set<string>();
  for (const token of requestedChains) {
    const match = resolveChainToken(token, allChains, aliasIndex);
    if (match) {
      resolved.add(match.id);
    } else if (token.trim()) {
      resolved.add(token.trim());
    }
  }
  return resolved;
}

export function resolvePreferredChainOrder(
  preferredTokens: string[],
  allChains: ChainModel[]
): string[] {
  const aliasIndex = buildChainAliasIndex(allChains);
  const orderedIds: string[] = [];
  const seen = new Set<string>();

  for (const token of preferredTokens) {
    const match = resolveChainToken(token, allChains, aliasIndex);
    const id = match?.id ?? token.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  return orderedIds;
}

export function classifyCoupon(
  coupon: CouponModel
): "personal" | "member" | "other" {
  const rawType = coupon.offerType ?? coupon.campaignType;
  if (rawType === "personalOffer") return "personal";
  if (rawType === "memberOffer") return "member";
  return "other";
}

function parseEpochMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

export function normalizeCoupon(
  coupon: CouponModel,
  chainMap: Map<string, ChainModel>,
  nowMs = Date.now()
): NormalizedCoupon {
  const content = coupon.offerContent ?? coupon.campaignContent ?? {};
  const discountType = classifyCoupon(coupon);
  const rawOfferType = coupon.offerType ?? coupon.campaignType ?? null;
  const offerId = coupon.offerId ?? coupon.campaignId ?? null;

  const chainIds = [
    ...new Set(
      (coupon.chainIds ?? [])
        .filter(Boolean)
        .map((id) => canonicalizeChainId(id, chainMap))
    ),
  ];
  const chains: ChainRef[] = chainIds.map((id) => ({
    id,
    name: chainMap.get(id)?.name ?? id,
  }));

  const validToMs = parseEpochMs(coupon.validTo);
  const isExpired = validToMs !== null ? validToMs < nowMs : false;

  const title =
    content.title?.trim() ||
    content.description?.trim() ||
    content.discountLabel?.trim() ||
    `Coupon ${coupon.couponId}`;

  return {
    couponId: coupon.couponId,
    offerId,
    discountType,
    rawOfferType,
    title,
    description: content.description?.trim() || null,
    discountLabel: content.discountLabel?.trim() || null,
    conditionLabel: content.conditionLabel?.trim() || null,
    isActivated: Boolean(coupon.activationTime),
    activationTime: coupon.activationTime ?? null,
    isRedeemed: Boolean(coupon.isRedeemed),
    redeemedCount: coupon.redeemedCount ?? null,
    redemptionLimit: coupon.redemptionLimit ?? null,
    isExpired,
    validFrom: coupon.validFrom ?? null,
    validTo: coupon.validTo ?? null,
    price: coupon.prices?.price ?? null,
    normalPrice: coupon.prices?.normalPrice ?? null,
    currency: coupon.prices?.currency ?? null,
    pricePerUnit: content.pricePerUnit ?? coupon.prices?.pricePerUnit ?? null,
    unitOfMeasure: content.unitOfMeasure ?? null,
    normalPriceText: content.normalPriceText ?? null,
    leafletOfferId: content.leafletOfferId ?? null,
    leafletCatalogueId: content.leafletCatalogueId ?? null,
    chains,
    chainIds,
    storeIds: [...(coupon.storeIds ?? [])],
    alsoValidAt: [],
    displayPriority: coupon.displayPriority ?? Number.MAX_SAFE_INTEGER,
    imageUrl: content.imageUrl ?? null,
  };
}

export function normalizeLeaflet(
  catalog: LeafletCatalogModel,
  chainMap: Map<string, ChainModel>,
  nowMs = Date.now()
): NormalizedLeaflet {
  const validToMs = parseEpochMs(catalog.validTo);
  const isExpired = validToMs !== null ? validToMs < nowMs : false;
  const canonicalChainId = catalog.chainId
    ? canonicalizeChainId(catalog.chainId, chainMap)
    : catalog.chainId;
  const chainName = chainMap.get(canonicalChainId)?.name ?? canonicalChainId;

  return {
    catalogId: catalog.id,
    chainId: canonicalChainId,
    chainName,
    label: catalog.label?.trim() || `${chainName} Tilbudsavis`,
    validFrom: catalog.validFrom ?? null,
    validTo: catalog.validTo ?? null,
    isExpired,
    incitoUrl: catalog.incitoUrl ?? null,
    pagedUrl: catalog.pagedUrl ?? null,
    tags: [...(catalog.tags ?? [])],
  };
}

function matchesSearchCoupon(coupon: NormalizedCoupon, needle: string): boolean {
  if (!needle) return true;
  const haystack = [
    coupon.title,
    coupon.description,
    coupon.discountLabel,
    coupon.conditionLabel,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function matchesSearchLeaflet(
  leaflet: NormalizedLeaflet,
  needle: string
): boolean {
  if (!needle) return true;
  const haystack = [leaflet.label, leaflet.chainName, ...leaflet.tags]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function compareCoupons(a: NormalizedCoupon, b: NormalizedCoupon): number {
  if (a.displayPriority !== b.displayPriority) {
    return a.displayPriority - b.displayPriority;
  }
  const aValid = parseEpochMs(a.validTo) ?? Number.MAX_SAFE_INTEGER;
  const bValid = parseEpochMs(b.validTo) ?? Number.MAX_SAFE_INTEGER;
  if (aValid !== bValid) {
    return aValid - bValid;
  }
  return a.title.localeCompare(b.title, "da");
}

function compareLeaflets(a: NormalizedLeaflet, b: NormalizedLeaflet): number {
  const aFrom = parseEpochMs(a.validFrom) ?? 0;
  const bFrom = parseEpochMs(b.validFrom) ?? 0;
  if (aFrom !== bFrom) {
    return bFrom - aFrom;
  }
  return a.label.localeCompare(b.label, "da");
}

export interface GroupAndSortOptions {
  coupons?: CouponModel[];
  leaflets?: LeafletCatalogModel[];
  chains: ChainModel[];
  activationLimits?: Record<string, unknown> | null;
  types?: DiscountType[];
  filterChains?: string[];
  preferredChains?: string[];
  onlyActivated?: boolean;
  onlyUnactivated?: boolean;
  search?: string;
  includeExpired?: boolean;
  nowMs?: number;
}

export function groupAndSortByStore(
  options: GroupAndSortOptions
): GroupedDiscountsResponse {
  const nowMs = options.nowMs ?? Date.now();
  const includeExpired = options.includeExpired ?? false;
  const searchNeedle = options.search?.trim().toLowerCase() ?? "";
  const activeTypes = new Set<DiscountType>(
    options.types && options.types.length > 0
      ? options.types
      : ["personal", "member", "leaflet"]
  );

  const chainMap = new Map<string, ChainModel>();
  for (const chain of options.chains) {
    chainMap.set(chain.id, chain);
  }

  const filterChainSet = resolveChainFilter(
    options.filterChains,
    options.chains
  );
  const preferredChainIds = resolvePreferredChainOrder(
    options.preferredChains ?? [],
    options.chains
  );
  const preferredIndexMap = new Map<string, number>();
  preferredChainIds.forEach((id, idx) => preferredIndexMap.set(id, idx));

  const groupMap = new Map<
    string,
    {
      chainId: string;
      chainName: string;
      chainRank: number | null;
      personalOffers: NormalizedCoupon[];
      memberOffers: NormalizedCoupon[];
      leaflets: NormalizedLeaflet[];
    }
  >();

  const ensureGroup = (chainId: string) => {
    let existing = groupMap.get(chainId);
    if (!existing) {
      const chain = chainMap.get(chainId);
      existing = {
        chainId,
        chainName:
          chainId === GENERAL_CHAIN_ID
            ? GENERAL_CHAIN_NAME
            : chain?.name ?? chainId,
        chainRank:
          chainId === GENERAL_CHAIN_ID
            ? Number.MAX_SAFE_INTEGER
            : chain
              ? getChainSortRank(chain)
              : null,
        personalOffers: [],
        memberOffers: [],
        leaflets: [],
      };
      groupMap.set(chainId, existing);
    }
    return existing;
  };

  // Process coupons
  for (const rawCoupon of options.coupons ?? []) {
    const normalized = normalizeCoupon(rawCoupon, chainMap, nowMs);
    if (normalized.discountType === "other") continue;
    if (!activeTypes.has(normalized.discountType)) continue;
    if (!includeExpired && normalized.isExpired) continue;
    if (options.onlyActivated && !normalized.isActivated) continue;
    if (options.onlyUnactivated && normalized.isActivated) continue;
    if (!matchesSearchCoupon(normalized, searchNeedle)) continue;

    const targetChainIds =
      normalized.chainIds.length > 0 ? normalized.chainIds : [GENERAL_CHAIN_ID];

    for (const targetChainId of targetChainIds) {
      if (filterChainSet && !filterChainSet.has(targetChainId)) {
        continue;
      }

      const group = ensureGroup(targetChainId);
      const alsoValidAt = normalized.chains
        .filter((c) => c.id !== targetChainId)
        .map((c) => c.name);
      const itemForStore: NormalizedCoupon = {
        ...normalized,
        alsoValidAt,
      };

      if (normalized.discountType === "personal") {
        group.personalOffers.push(itemForStore);
      } else {
        group.memberOffers.push(itemForStore);
      }
    }
  }

  // Process leaflets (Avisen)
  if (activeTypes.has("leaflet")) {
    for (const rawCatalog of options.leaflets ?? []) {
      const normalized = normalizeLeaflet(rawCatalog, chainMap, nowMs);
      if (!includeExpired && normalized.isExpired) continue;
      if (!matchesSearchLeaflet(normalized, searchNeedle)) continue;

      const targetChainId = normalized.chainId || GENERAL_CHAIN_ID;
      if (filterChainSet && !filterChainSet.has(targetChainId)) {
        continue;
      }

      const group = ensureGroup(targetChainId);
      group.leaflets.push(normalized);
    }
  }

  // Sort items within each store group and compute counts
  const stores: StoreDiscountGroup[] = [];
  for (const group of groupMap.values()) {
    group.personalOffers.sort(compareCoupons);
    group.memberOffers.sort(compareCoupons);
    group.leaflets.sort(compareLeaflets);

    const personalActivated = group.personalOffers.filter(
      (c) => c.isActivated
    ).length;
    const personalUnactivated =
      group.personalOffers.length - personalActivated;
    const total =
      group.personalOffers.length +
      group.memberOffers.length +
      group.leaflets.length;

    if (total === 0) continue;

    const preferredRank = preferredIndexMap.has(group.chainId)
      ? preferredIndexMap.get(group.chainId)!
      : null;

    stores.push({
      chainId: group.chainId,
      chainName: group.chainName,
      isPreferred: preferredRank !== null,
      preferredRank,
      chainRank: group.chainRank,
      personalOffers: group.personalOffers,
      memberOffers: group.memberOffers,
      leaflets: group.leaflets,
      counts: {
        personal: group.personalOffers.length,
        personalActivated,
        personalUnactivated,
        member: group.memberOffers.length,
        leaflet: group.leaflets.length,
        total,
      },
    });
  }

  // Sort store groups: preferred chains first -> general last -> chain rank -> chain name
  stores.sort((a, b) => {
    if (a.preferredRank !== null && b.preferredRank !== null) {
      return a.preferredRank - b.preferredRank;
    }
    if (a.preferredRank !== null) return -1;
    if (b.preferredRank !== null) return 1;

    if (a.chainId === GENERAL_CHAIN_ID && b.chainId !== GENERAL_CHAIN_ID) {
      return 1;
    }
    if (b.chainId === GENERAL_CHAIN_ID && a.chainId !== GENERAL_CHAIN_ID) {
      return -1;
    }

    const aRank = a.chainRank ?? Number.MAX_SAFE_INTEGER;
    const bRank = b.chainRank ?? Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;

    return a.chainName.localeCompare(b.chainName, "da");
  });

  const preferredChainsApplied = preferredChainIds.map(
    (id) => chainMap.get(id)?.name ?? id
  );

  // Deduplicate summary counts across multi-chain coupons
  const uniquePersonalIds = new Set<string>();
  const uniqueMemberIds = new Set<string>();
  const uniqueLeafletIds = new Set<string>();
  for (const s of stores) {
    for (const c of s.personalOffers) uniquePersonalIds.add(c.couponId);
    for (const c of s.memberOffers) uniqueMemberIds.add(c.couponId);
    for (const l of s.leaflets) uniqueLeafletIds.add(l.catalogId);
  }

  return {
    preferredChainsApplied,
    activationLimits: options.activationLimits ?? null,
    summary: {
      totalStoresWithDiscounts: stores.length,
      totalPersonalOffers: uniquePersonalIds.size,
      totalMemberOffers: uniqueMemberIds.size,
      totalLeaflets: uniqueLeafletIds.size,
    },
    stores,
  };
}

function formatPriceLine(c: NormalizedCoupon): string {
  const parts: string[] = [];
  if (c.price !== null) {
    parts.push(`${c.price} ${c.currency ?? "kr."}`.trim());
  }
  if (c.normalPrice !== null) {
    parts.push(`normal ${c.normalPrice} ${c.currency ?? "kr."}`.trim());
  } else if (c.normalPriceText) {
    parts.push(c.normalPriceText);
  }
  if (c.discountLabel) {
    parts.push(c.discountLabel);
  }
  return parts.join(" · ");
}

export function formatDiscountsMarkdown(
  result: GroupedDiscountsResponse
): string {
  const lines: string[] = [];
  lines.push(
    `Found ${result.summary.totalPersonalOffers} Personlige Tilbud, ${result.summary.totalMemberOffers} Medlemstilbud, and ${result.summary.totalLeaflets} Avisen leaflets across ${result.summary.totalStoresWithDiscounts} store group(s).`
  );
  if (result.preferredChainsApplied.length > 0) {
    lines.push(
      `Preferred store order: ${result.preferredChainsApplied.join(" > ")}`
    );
  }
  if (result.activationLimits) {
    lines.push(
      `Activation limits: ${JSON.stringify(result.activationLimits)}`
    );
  }

  for (const store of result.stores) {
    lines.push("");
    lines.push(
      `## ${store.chainName} (${store.chainId})${store.isPreferred ? " ★ Preferred" : ""}`
    );

    if (store.personalOffers.length > 0) {
      lines.push(
        `### Personlige Tilbud (${store.counts.personalActivated}/${store.counts.personal} activated)`
      );
      for (const c of store.personalOffers) {
        const status = c.isActivated ? "[ACTIVATED]" : "[NOT ACTIVATED]";
        const priceInfo = formatPriceLine(c);
        const valid = c.validTo ? `valid to ${c.validTo.slice(0, 10)}` : "";
        const also =
          c.alsoValidAt.length > 0
            ? ` (also: ${c.alsoValidAt.join(", ")})`
            : "";
        lines.push(
          `- ${status} **${c.title}**${priceInfo ? ` — ${priceInfo}` : ""}${valid ? ` (${valid})` : ""}${also} · couponId: \`${c.couponId}\``
        );
      }
    }

    if (store.memberOffers.length > 0) {
      lines.push(`### Medlemstilbud (${store.counts.member})`);
      for (const c of store.memberOffers) {
        const priceInfo = formatPriceLine(c);
        const valid = c.validTo ? `valid to ${c.validTo.slice(0, 10)}` : "";
        const also =
          c.alsoValidAt.length > 0
            ? ` (also: ${c.alsoValidAt.join(", ")})`
            : "";
        lines.push(
          `- **${c.title}**${priceInfo ? ` — ${priceInfo}` : ""}${valid ? ` (${valid})` : ""}${also} · couponId: \`${c.couponId}\``
        );
      }
    }

    if (store.leaflets.length > 0) {
      lines.push(`### Avisen (${store.counts.leaflet})`);
      for (const l of store.leaflets) {
        const range =
          l.validFrom || l.validTo
            ? `${l.validFrom?.slice(0, 10) ?? "?"} → ${l.validTo?.slice(0, 10) ?? "?"}`
            : "";
        const url = l.incitoUrl || l.pagedUrl || "";
        lines.push(
          `- **${l.label}**${range ? ` (${range})` : ""} · catalogId: \`${l.catalogId}\`${url ? ` · ${url}` : ""}`
        );
      }
    }
  }

  return lines.join("\n");
}
