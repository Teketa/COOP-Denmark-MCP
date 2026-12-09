import os from "node:os";
import path from "node:path";
import type {
  AppConfiguration,
  OidcData,
  WebServiceConfig,
} from "./types.js";

export const DEFAULT_COOP_API_BASE_URL = "https://api.coopdk.lobyco.net/";
export const DEFAULT_LOGIN_SCOPES = [
  "offline_access",
  "openid",
  "legacy-low-security",
] as const;
export const DEFAULT_AUTH_SERVICES = [
  "promotion",
  "store",
  "leaflet",
  "dataplatformApi",
] as const;

export const LEGACY_COMPAT_SCOPES = new Set([
  "legacy-low-security",
  "legacy-high-security",
  "pin.edit",
]);

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface RuntimeSettings {
  apiBaseUrl: string;
  tokenFile: string;
  preferredChains: string[];
}

export function normalizeTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

export function parsePreferredChainsEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function loadRuntimeSettings(
  env: NodeJS.ProcessEnv = process.env
): RuntimeSettings {
  const rawBase = env.COOP_API_BASE_URL?.trim() || DEFAULT_COOP_API_BASE_URL;
  const tokenFile =
    env.COOP_TOKEN_FILE?.trim() ||
    path.join(os.homedir(), ".config", "coop-mcp", "tokens.json");
  const preferredChains = parsePreferredChainsEnv(env.COOP_PREFERRED_CHAINS);

  return {
    apiBaseUrl: normalizeTrailingSlash(rawBase),
    tokenFile,
    preferredChains,
  };
}

export class AppConfigManager {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly ttlMs: number;
  private cachedConfig: AppConfiguration | null = null;
  private cachedAt = 0;

  constructor(options?: {
    baseUrl?: string;
    fetchImpl?: FetchLike;
    ttlMs?: number;
  }) {
    this.baseUrl = normalizeTrailingSlash(
      options?.baseUrl || DEFAULT_COOP_API_BASE_URL
    );
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.ttlMs = options?.ttlMs ?? 15 * 60 * 1000;
  }

  async getConfig(forceRefresh = false): Promise<AppConfiguration> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedConfig &&
      now - this.cachedAt < this.ttlMs
    ) {
      return this.cachedConfig;
    }

    const url = new URL("appconfig/v1/AppConfiguration", this.baseUrl);
    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Failed to fetch COOP AppConfiguration (${response.status} ${response.statusText}): ${body.slice(0, 300)}`
      );
    }

    const raw = (await response.json()) as Record<string, unknown>;
    const parsed = (
      raw &&
      typeof raw === "object" &&
      "data" in raw &&
      raw.data &&
      typeof raw.data === "object"
        ? raw.data
        : raw
    ) as AppConfiguration;
    if (!parsed || typeof parsed !== "object" || !parsed.endpoints) {
      throw new Error(
        "COOP AppConfiguration response is missing 'endpoints' object"
      );
    }

    this.cachedConfig = parsed;
    this.cachedAt = now;
    return parsed;
  }

  async getOidcData(forceRefresh = false): Promise<OidcData> {
    const config = await this.getConfig(forceRefresh);
    const oidc = config.oidc;
    if (
      !oidc?.configuration?.authorizationEndpoint ||
      !oidc?.configuration?.tokenEndpoint ||
      !oidc?.client?.clientId ||
      !Array.isArray(oidc.client.redirectUris) ||
      oidc.client.redirectUris.length === 0
    ) {
      throw new Error(
        "COOP AppConfiguration is missing required 'oidc.configuration' or 'oidc.client' fields"
      );
    }
    return oidc;
  }

  async getServiceConfig(
    serviceName: string,
    forceRefresh = false
  ): Promise<WebServiceConfig> {
    const config = await this.getConfig(forceRefresh);
    const entry = config.endpoints[serviceName];
    if (!entry || !entry.baseUrl) {
      const available = Object.keys(config.endpoints).sort().join(", ");
      throw new Error(
        `COOP service '${serviceName}' not found in AppConfiguration.endpoints. Available keys: ${available}`
      );
    }

    return {
      ...entry,
      baseUrl: normalizeTrailingSlash(entry.baseUrl),
    };
  }

  async getAuthRequirements(
    serviceNames: readonly string[] = DEFAULT_AUTH_SERVICES,
    extraScopes: readonly string[] = []
  ): Promise<{ scopes: string[]; audiences: string[] }> {
    const config = await this.getConfig();
    const scopes = new Set<string>([...DEFAULT_LOGIN_SCOPES, ...extraScopes]);
    const audiences = new Set<string>();

    for (const serviceName of serviceNames) {
      const svc = config.endpoints[serviceName];
      if (!svc?.auth) continue;
      for (const s of svc.auth.scopes ?? []) {
        if (s) scopes.add(s);
      }
      for (const a of svc.auth.audiences ?? []) {
        if (a) audiences.add(a);
      }
    }

    return {
      scopes: [...scopes],
      audiences: [...audiences],
    };
  }
}
