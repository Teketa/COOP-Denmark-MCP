export interface OidcConfiguration {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  logoutEndpoint?: string;
}

export interface OidcClient {
  clientId: string;
  redirectUris: string[];
}

export interface OidcData {
  configuration: OidcConfiguration;
  client: OidcClient;
}

export interface WebServiceAuthConfig {
  audiences?: string[];
  scopes?: string[];
}

export interface WebServiceConfig {
  baseUrl: string;
  subscriptionKey?: string;
  auth?: WebServiceAuthConfig;
  readTimeout?: number;
  writeTimeout?: number;
  status?: string;
}

export interface AppConfiguration {
  oidc: OidcData;
  endpoints: Record<string, WebServiceConfig>;
  storeFinderConfig?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AuthTokenResponse {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
}

export interface StoredTokenData {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: number;
  clientId?: string;
  scopes: string[];
  audiences: string[];
  updatedAt: number;
}

export interface PendingPkceLogin {
  codeVerifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
  clientId: string;
  tokenEndpoint: string;
  scopes: string[];
  audiences: string[];
  createdAt: number;
}

export interface PricesModel {
  currency?: string | null;
  price?: number | null;
  normalPrice?: number | null;
  pricePerUnit?: number | null;
  normalPricePerUnit?: number | null;
}

export interface OfferContentModel {
  title?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  discountLabel?: string | null;
  pricePerUnitLabelEnabled?: boolean | null;
  pricePerUnit?: string | number | null;
  unitOfMeasure?: string | null;
  normalPriceText?: string | null;
  leafletOfferId?: string | null;
  leafletCatalogueId?: string | null;
  leafletProducts?: unknown[] | null;
  iconTags?: string[] | null;
  isFreeChoice?: boolean | null;
  conditionLabel?: string | null;
  barcode?: string | null;
  [key: string]: unknown;
}

export interface CouponModel {
  couponId: string;
  offerId?: string | null;
  campaignId?: string | null;
  offerType?: string | null;
  campaignType?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  activationTime?: string | null;
  dateToPickUp?: string | null;
  prices?: PricesModel | null;
  offerContent?: OfferContentModel | null;
  campaignContent?: OfferContentModel | null;
  discount?: Record<string, unknown> | null;
  storeIds?: string[] | null;
  chainIds?: string[] | null;
  isRedeemed?: boolean | null;
  redeemedCount?: number | null;
  redemptionLimit?: number | null;
  displayPriority?: number | null;
  [key: string]: unknown;
}

export interface CouponsListResponse {
  coupons: CouponModel[];
  activationLimits?: Record<string, unknown> | null;
}

export interface ChainModel {
  id: string;
  name: string;
  rank?: number;
  displayOrder?: number;
  color?: string | null;
  logoUrl?: string | null;
  logoWhiteUrl?: string | null;
  logoAliasUrl?: string | null;
  logoAssetHash?: string | null;
  pinIconUrl?: string | null;
  isAvailableForStoreSelection?: boolean;
  isBasic?: boolean;
  [key: string]: unknown;
}

export interface StoreModel {
  id: string;
  name?: string;
  chainId?: string;
  chain?: ChainModel;
  address?: Record<string, unknown> | string;
  city?: string;
  zipCode?: string;
  street?: string;
  latitude?: number;
  longitude?: number;
  openingHours?: unknown;
  [key: string]: unknown;
}

export interface LeafletCatalogModel {
  id: string;
  chainId: string;
  validFrom?: string | null;
  validTo?: string | null;
  pagedUrl?: string | null;
  incitoUrl?: string | null;
  images?: unknown;
  label?: string | null;
  tags?: string[] | null;
  [key: string]: unknown;
}

export interface LeafletOfferModel {
  offerId: string;
  heading?: string | null;
  products?: unknown[] | null;
  [key: string]: unknown;
}

export interface ParsedIncitoOffer {
  id?: string;
  title: string;
  subtitle?: string;
  price?: string | number;
  normalPrice?: string | number;
  currency?: string;
  savings?: string;
  unitPrice?: string;
  unitSize?: string;
  validFrom?: string;
  validTo?: string;
  businessName?: string;
  raw?: Record<string, unknown>;
}

export type DiscountType = "personal" | "member" | "leaflet";

export interface ChainRef {
  id: string;
  name: string;
}

export interface NormalizedCoupon {
  couponId: string;
  offerId: string | null;
  discountType: "personal" | "member" | "other";
  rawOfferType: string | null;
  title: string;
  description: string | null;
  discountLabel: string | null;
  conditionLabel: string | null;
  isActivated: boolean;
  activationTime: string | null;
  isRedeemed: boolean;
  redeemedCount: number | null;
  redemptionLimit: number | null;
  isExpired: boolean;
  validFrom: string | null;
  validTo: string | null;
  price: number | null;
  normalPrice: number | null;
  currency: string | null;
  pricePerUnit: string | number | null;
  unitOfMeasure: string | null;
  normalPriceText: string | null;
  leafletOfferId: string | null;
  leafletCatalogueId: string | null;
  chains: ChainRef[];
  chainIds: string[];
  storeIds: string[];
  alsoValidAt: string[];
  displayPriority: number;
  imageUrl: string | null;
}

export interface NormalizedLeaflet {
  catalogId: string;
  chainId: string;
  chainName: string;
  label: string;
  validFrom: string | null;
  validTo: string | null;
  isExpired: boolean;
  incitoUrl: string | null;
  pagedUrl: string | null;
  tags: string[];
}

export interface StoreDiscountGroup {
  chainId: string;
  chainName: string;
  isPreferred: boolean;
  preferredRank: number | null;
  chainRank: number | null;
  personalOffers: NormalizedCoupon[];
  memberOffers: NormalizedCoupon[];
  leaflets: NormalizedLeaflet[];
  counts: {
    personal: number;
    personalActivated: number;
    personalUnactivated: number;
    member: number;
    leaflet: number;
    total: number;
  };
}

export interface GroupedDiscountsResponse {
  preferredChainsApplied: string[];
  activationLimits: Record<string, unknown> | null;
  summary: {
    totalStoresWithDiscounts: number;
    totalPersonalOffers: number;
    totalMemberOffers: number;
    totalLeaflets: number;
  };
  stores: StoreDiscountGroup[];
}
