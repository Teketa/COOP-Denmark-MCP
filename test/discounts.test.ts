import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCoupon,
  expandChainIdsForQuery,
  formatDiscountsMarkdown,
  groupAndSortByStore,
  resolveChainFilter,
} from "../src/discounts.js";
import type {
  ChainModel,
  CouponModel,
  LeafletCatalogModel,
} from "../src/types.js";

const CHAINS: ChainModel[] = [
  { id: "8", name: "Coop 365 (Legacy)", displayOrder: 5 },
  { id: "2", name: "Kvickly", displayOrder: 2 },
  { id: "3", name: "SuperBrugsen", displayOrder: 1 },
  { id: "4", name: "Brugsen", displayOrder: 3 },
  { id: "coop365", name: "365 discount", displayOrder: 4 },
];

const COUPONS: CouponModel[] = [
  {
    couponId: "c-brugsen-personal",
    offerType: "personalOffer",
    activationTime: null,
    validFrom: "2026-12-01T00:00:00Z",
    validTo: "2026-12-20T23:59:59Z",
    chainIds: ["4"],
    offerContent: {
      title: "Økologisk Kaffe",
      discountLabel: "Spar 15 kr.",
    },
    prices: { currency: "DKK", price: 35, normalPrice: 50 },
    displayPriority: 10,
  },
  {
    couponId: "c-super-personal-unactivated",
    campaignType: "personalOffer",
    campaignId: "camp-1",
    activationTime: null,
    validFrom: "2026-12-01T00:00:00Z",
    validTo: "2026-12-20T23:59:59Z",
    chainIds: ["3"],
    campaignContent: {
      title: "Kyllingebryst",
      discountLabel: "25% rabat",
    },
    prices: { currency: "DKK", price: 29, normalPrice: 39 },
    displayPriority: 2,
  },
  {
    couponId: "c-365-and-super-member",
    offerType: "memberOffer",
    activationTime: null,
    validFrom: "2026-12-01T00:00:00Z",
    validTo: "2026-12-15T23:59:59Z",
    chainIds: ["coop365", "3"],
    offerContent: {
      title: "Arla Mælk",
      description: "Medlemstilbud i SuperBrugsen og 365discount",
    },
    prices: { currency: "DKK", price: 10, normalPrice: 14 },
    displayPriority: 1,
  },
  {
    couponId: "c-expired",
    offerType: "personalOffer",
    validTo: "2025-01-01T00:00:00Z",
    chainIds: ["3"],
    offerContent: { title: "Gammelt tilbud" },
  },
  {
    couponId: "c-general-personal",
    offerType: "personalOffer",
    activationTime: "2026-12-02T10:00:00Z",
    validTo: "2026-12-30T23:59:59Z",
    chainIds: [],
    offerContent: { title: "Coop Medlemsrabat på brød" },
  },
];

const LEAFLETS: LeafletCatalogModel[] = [
  {
    id: "cat-365",
    chainId: "coop365",
    label: "365discount Avis Uge 50",
    validFrom: "2026-12-07T00:00:00Z",
    validTo: "2026-12-14T23:59:59Z",
    incitoUrl: "https://example.com/incito/365",
    pagedUrl: "https://example.com/paged/365",
  },
  {
    id: "cat-kvickly",
    chainId: "2",
    label: "Kvickly Tilbudsavis",
    validFrom: "2026-12-07T00:00:00Z",
    validTo: "2026-12-14T23:59:59Z",
    incitoUrl: "https://example.com/incito/kvickly",
  },
];

test("classifyCoupon distinguishes personalOffer and memberOffer including campaignType alias", () => {
  assert.equal(classifyCoupon({ couponId: "1", offerType: "personalOffer" }), "personal");
  assert.equal(classifyCoupon({ couponId: "2", campaignType: "memberOffer" }), "member");
  assert.equal(classifyCoupon({ couponId: "3", offerType: "unknown" }), "other");
});

test("resolveChainFilter handles friendly chain names and prefers coop365 over legacy 365", () => {
  const resolved = resolveChainFilter(["Superbrugsen", "365 Discount"], CHAINS);
  assert.deepEqual([...(resolved ?? [])].sort(), ["3", "coop365"]);
  const shortAlias = resolveChainFilter(["365discount"], CHAINS);
  assert.deepEqual([...(shortAlias ?? [])], ["coop365"]);

  const legacyId = resolveChainFilter(["8"], CHAINS);
  assert.deepEqual([...(legacyId ?? [])], ["coop365"]);
  const legacyName = resolveChainFilter(["Coop 365 (Legacy)"], CHAINS);
  assert.deepEqual([...(legacyName ?? [])], ["coop365"]);
  assert.deepEqual(
    expandChainIdsForQuery(["coop365"], CHAINS).sort(),
    ["8", "coop365"]
  );
});

test("groupAndSortByStore groups by chain with preferred chains first and general last", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const result = groupAndSortByStore({
    coupons: COUPONS,
    leaflets: LEAFLETS,
    chains: CHAINS,
    preferredChains: ["SuperBrugsen", "365discount"],
    nowMs,
  });

  // Order should be: SuperBrugsen -> 365 discount -> Kvickly (displayOrder 2) -> Brugsen (displayOrder 3) -> general
  assert.deepEqual(
    result.stores.map((s) => s.chainId),
    ["3", "coop365", "2", "4", "general"]
  );

  // Expired coupon was excluded by default
  assert.equal(result.summary.totalPersonalOffers, 3);
  assert.equal(result.summary.totalMemberOffers, 1);
  assert.equal(result.summary.totalLeaflets, 2);

  // Multi-chain coupon lists other valid store
  const superGroup = result.stores[0];
  assert.equal(superGroup.isPreferred, true);
  assert.equal(superGroup.memberOffers[0].couponId, "c-365-and-super-member");
  assert.deepEqual(superGroup.memberOffers[0].alsoValidAt, ["365 discount"]);

  const md = formatDiscountsMarkdown(result);
  assert.match(md, /## SuperBrugsen \(3\) ★ Preferred/);
  assert.match(md, /\[NOT ACTIVATED\] \*\*Kyllingebryst\*\*/);
});

test("groupAndSortByStore filters by onlyUnactivated, filterChains, and search", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const filtered = groupAndSortByStore({
    coupons: COUPONS,
    leaflets: LEAFLETS,
    chains: CHAINS,
    filterChains: ["SuperBrugsen", "365 Discount"],
    onlyUnactivated: true,
    search: "kylling",
    nowMs,
  });

  assert.equal(filtered.stores.length, 1);
  assert.equal(filtered.stores[0].chainId, "3");
  assert.equal(filtered.stores[0].personalOffers.length, 1);
  assert.equal(filtered.stores[0].leaflets.length, 0);
});

test("merges legacy Coop 365 (id '8') personal coupons into canonical 365 discount group", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const legacyCoupons: CouponModel[] = [
    {
      couponId: "c-legacy-365",
      offerType: "personalOffer",
      activationTime: null,
      validTo: "2026-12-12T23:59:59Z",
      chainIds: ["8"],
      offerContent: { title: "Forårsløg" },
      prices: { currency: "DKK", price: 7, normalPrice: 10 },
      displayPriority: 1,
    },
    {
      couponId: "c-both-365",
      offerType: "personalOffer",
      activationTime: "2026-12-08T10:00:00Z",
      validTo: "2026-12-12T23:59:59Z",
      chainIds: ["8", "coop365"],
      offerContent: { title: "Änglamark økologisk avocado" },
      prices: { currency: "DKK", price: 22, normalPrice: 30 },
      displayPriority: 2,
    },
  ];
  const threeSixtyFiveLeaflet: LeafletCatalogModel[] = [
    {
      id: "cat-365",
      chainId: "coop365",
      label: "365 discount Avis",
      validTo: "2026-12-14T23:59:59Z",
      incitoUrl: "https://example.com/incito/365",
    },
  ];

  const filtered = groupAndSortByStore({
    coupons: legacyCoupons,
    leaflets: threeSixtyFiveLeaflet,
    chains: CHAINS,
    filterChains: ["365"],
    preferredChains: ["SuperBrugsen", "365discount"],
    nowMs,
  });

  assert.equal(filtered.stores.length, 1);
  assert.equal(filtered.stores[0].chainId, "coop365");
  assert.equal(filtered.stores[0].chainName, "365 discount");
  assert.equal(filtered.stores[0].isPreferred, true);
  assert.equal(filtered.stores[0].personalOffers.length, 2);
  assert.equal(filtered.stores[0].leaflets.length, 1);
  assert.deepEqual(filtered.stores[0].personalOffers[1].alsoValidAt, []);

  const unfiltered = groupAndSortByStore({
    coupons: legacyCoupons,
    leaflets: threeSixtyFiveLeaflet,
    chains: CHAINS,
    preferredChains: ["SuperBrugsen", "365discount"],
    nowMs,
  });
  assert.deepEqual(
    unfiltered.stores.map((s) => s.chainId),
    ["coop365"]
  );
});
