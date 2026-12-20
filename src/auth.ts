import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfigManager, FetchLike } from "./config.js";
import type {
  AuthTokenResponse,
  PendingPkceLogin,
  StoredTokenData,
} from "./types.js";

const ALPHANUMERIC =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export class AuthRequiredError extends Error {
  constructor(
    message = "Not authenticated with COOP. Run 'coop_login_start' + 'coop_login_complete' (or 'npm run login') first."
  ) {
    super(message);
    this.name = "AuthRequiredError";
  }
}

export function generateRandomString(length: number): string {
  if (length <= 0) {
    throw new Error("length must be positive");
  }
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHANUMERIC[bytes[i] % ALPHANUMERIC.length];
  }
  return out;
}

export function generateCodeVerifier(length = 64): string {
  return generateRandomString(length);
}

export function computeCodeChallenge(codeVerifier: string): string {
  const digest = crypto.createHash("sha256").update(codeVerifier).digest();
  return digest
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export interface UnwrappedMitIdStep {
  kind: "mitid_launch" | "mitid_return";
  nextUrl: string;
  message: string;
}

const MITID_LAUNCH_MSG =
  "Detected COOP MitID app-link redirect. Close browser DevTools if open, open this unwrapped URL in the SAME browser tab, complete MitID, and paste the next URL (e.g. deep-link-confirmation or mobile-app/auth-redirect) here:";

const MITID_RETURN_MSG =
  "Detected COOP MitID completion link. Open this unwrapped returnUrl in the SAME browser tab to finish login and obtain the final https://mobile-app/auth-redirect?code=... URL:";

function asHttpsUrl(candidate: string | null | undefined): string | null {
  if (!candidate) return null;
  try {
    const u = new URL(candidate.trim());
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export function unwrapCoopMitIdAppLink(
  input: string
): UnwrappedMitIdStep | null {
  const trimmed = input.trim();
  if (!trimmed.includes("://")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.searchParams.has("code")) {
    return null;
  }

  // Match across both host and pathname so custom schemes like coop-member://mitid-result also work
  const routeText = `${parsed.hostname}${parsed.pathname}`.toLowerCase();

  if (routeText.includes("/mit-id")) {
    const redirectUrl = parsed.searchParams.get("redirect_url");
    if (redirectUrl) {
      let nextCandidate = redirectUrl;
      try {
        const inner = new URL(redirectUrl);
        const innerRoute = `${inner.hostname}${inner.pathname}`.toLowerCase();
        if (innerRoute.includes("mitid-authentication")) {
          nextCandidate = inner.searchParams.get("url") || redirectUrl;
        }
      } catch {
        // Keep redirectUrl if inner URL fails to parse
      }
      const nextUrl = asHttpsUrl(nextCandidate);
      if (nextUrl) {
        return { kind: "mitid_launch", nextUrl, message: MITID_LAUNCH_MSG };
      }
    }
  }

  if (routeText.includes("mitid-authentication")) {
    const nextUrl = asHttpsUrl(parsed.searchParams.get("url"));
    if (nextUrl) {
      return { kind: "mitid_launch", nextUrl, message: MITID_LAUNCH_MSG };
    }
  }

  if (routeText.includes("deep-link-confirmation")) {
    const redirectUrl = parsed.searchParams.get("redirect_url");
    if (redirectUrl) {
      const nested = unwrapCoopMitIdAppLink(redirectUrl);
      if (nested) {
        return nested;
      }
      const nextUrl = asHttpsUrl(redirectUrl);
      if (nextUrl) {
        return { kind: "mitid_return", nextUrl, message: MITID_RETURN_MSG };
      }
    }
  }

  if (
    routeText.includes("mitid-result") ||
    routeText.includes("mitid-redirect")
  ) {
    const nextUrl = asHttpsUrl(
      parsed.searchParams.get("returnUrl") ?? parsed.searchParams.get("url")
    );
    if (nextUrl) {
      return { kind: "mitid_return", nextUrl, message: MITID_RETURN_MSG };
    }
  }

  return null;
}

export function parseAuthorizationCallback(input: string): {
  code: string;
  state?: string;
} {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Empty authorization callback or code.");
  }

  // Handle full URL (custom scheme like coop-member://... or https://...) or query string
  if (trimmed.includes("://") || trimmed.startsWith("?")) {
    let parsed: URL;
    try {
      parsed = trimmed.startsWith("?")
        ? new URL(`https://localhost/callback${trimmed}`)
        : new URL(trimmed);
    } catch {
      throw new Error(
        "Could not parse redirect URL. Please paste the complete redirect URL or the raw 'code' parameter."
      );
    }

    const params = parsed.searchParams;
    const error = params.get("error");
    if (error) {
      const desc = params.get("error_description");
      throw new Error(
        `COOP login failed (${error})${desc ? `: ${desc}` : ""}`
      );
    }

    const code = params.get("code")?.trim();
    if (!code) {
      // Check URL hash fragment in case parameters arrived in #...
      if (parsed.hash && parsed.hash.includes("code=")) {
        const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
        const hashErr = hashParams.get("error");
        if (hashErr) {
          const desc = hashParams.get("error_description");
          throw new Error(
            `COOP login failed (${hashErr})${desc ? `: ${desc}` : ""}`
          );
        }
        const hashCode = hashParams.get("code")?.trim();
        if (hashCode) {
          return {
            code: hashCode,
            state: hashParams.get("state")?.trim() || undefined,
          };
        }
      }
      throw new Error(
        "Redirect URL does not contain a 'code' query parameter."
      );
    }

    return {
      code,
      state: params.get("state")?.trim() || undefined,
    };
  }

  // Raw code fallback
  if (/\s/.test(trimmed)) {
    throw new Error(
      "Authorization code contains whitespace. Paste either the full redirect URL or the raw code string."
    );
  }

  return { code: trimmed };
}

async function writeSecureJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, filePath);
}

async function readJsonOrNull<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

export class TokenStore {
  readonly tokenFilePath: string;
  readonly pendingFilePath: string;

  constructor(tokenFilePath: string) {
    this.tokenFilePath = tokenFilePath;
    this.pendingFilePath = path.join(
      path.dirname(tokenFilePath),
      "pending-login.json"
    );
  }

  async load(): Promise<StoredTokenData | null> {
    return readJsonOrNull<StoredTokenData>(this.tokenFilePath);
  }

  async save(tokens: StoredTokenData): Promise<void> {
    await writeSecureJson(this.tokenFilePath, tokens);
  }

  async clear(): Promise<void> {
    await fs.rm(this.tokenFilePath, { force: true });
  }

  async loadPendingLogin(): Promise<PendingPkceLogin | null> {
    return readJsonOrNull<PendingPkceLogin>(this.pendingFilePath);
  }

  async savePendingLogin(pending: PendingPkceLogin): Promise<void> {
    await writeSecureJson(this.pendingFilePath, pending);
  }

  async clearPendingLogin(): Promise<void> {
    await fs.rm(this.pendingFilePath, { force: true });
  }
}

export interface LoginStartResult {
  authorizationUrl: string;
  redirectUri: string;
  availableRedirectUris: string[];
  state: string;
  scopes: string[];
  audiences: string[];
  instructions: string;
}

export interface AuthStatusResult {
  authenticated: boolean;
  expiresAt: string | null;
  isExpired: boolean;
  hasRefreshToken: boolean;
  tokenFile: string;
  scopes: string[];
  audiences: string[];
  hasPendingLogin: boolean;
}

export interface RefreshIfNeededResult {
  refreshed: boolean;
  reason: "refreshed" | "not_due" | "no_refresh_token";
  status: AuthStatusResult;
}

const PENDING_LOGIN_MAX_AGE_MS = 15 * 60 * 1000;
const EXPIRY_SKEW_MS = 60 * 1000;
export const DEFAULT_PROACTIVE_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

export class CoopAuthManager {
  private readonly configManager: AppConfigManager;
  private readonly tokenStore: TokenStore;
  private readonly fetchImpl: FetchLike;
  private inflightRefresh: Promise<StoredTokenData> | null = null;

  constructor(options: {
    configManager: AppConfigManager;
    tokenStore: TokenStore;
    fetchImpl?: FetchLike;
  }) {
    this.configManager = options.configManager;
    this.tokenStore = options.tokenStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async startLogin(options?: {
    redirectUriIndex?: number;
    extraScopes?: string[];
  }): Promise<LoginStartResult> {
    const oidc = await this.configManager.getOidcData();
    const { scopes, audiences } = await this.configManager.getAuthRequirements(
      undefined,
      options?.extraScopes ?? []
    );

    const redirectUris = oidc.client.redirectUris;
    const idx = options?.redirectUriIndex ?? 0;
    const redirectUri =
      redirectUris[idx] ?? redirectUris[0];

    // Match f90.emit: state 8..15 chars, nonce 32 chars, codeVerifier 64 chars
    const stateLength = 8 + crypto.randomInt(8);
    const state = generateRandomString(stateLength);
    const nonce = generateRandomString(32);
    const codeVerifier = generateCodeVerifier(64);
    const codeChallenge = computeCodeChallenge(codeVerifier);

    const authUrl = new URL(oidc.configuration.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    if (scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }
    if (audiences.length > 0) {
      authUrl.searchParams.set("audience", audiences.join(" "));
    }
    authUrl.searchParams.set("client_id", oidc.client.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("hideHeader", "true");

    const pending: PendingPkceLogin = {
      codeVerifier,
      state,
      nonce,
      redirectUri,
      clientId: oidc.client.clientId,
      tokenEndpoint: oidc.configuration.tokenEndpoint,
      scopes,
      audiences,
      createdAt: Date.now(),
    };
    await this.tokenStore.savePendingLogin(pending);

    const instructions = [
      "1. Keep browser DevTools (F12) CLOSED (MitID pauses if DevTools is open), open authorizationUrl, and enter your COOP email/phone.",
      "2. If COOP stops at 'Log ind med MitID' (.../mit-id?...) or 'Fortsæt til Coop appen' (.../deep-link-confirmation?...), do NOT click the button — copy the address bar URL and pass it to coop_login_complete (or paste it into the CLI) to unwrap the direct browser URL.",
      `3. After completing login, your browser will redirect to '${redirectUri}?code=...&state=...' (it will show a 'can't reach this page' error, which is normal). Copy that full URL and pass it to coop_login_complete (or paste it into the CLI).`,
    ].join("\n");

    return {
      authorizationUrl: authUrl.toString(),
      redirectUri,
      availableRedirectUris: redirectUris,
      state,
      scopes,
      audiences,
      instructions,
    };
  }

  async completeLogin(
    callbackUrlOrCode: string,
    stateOverride?: string
  ): Promise<AuthStatusResult> {
    const pending = await this.tokenStore.loadPendingLogin();
    if (!pending) {
      throw new Error(
        "No pending PKCE login found. Start a new login with coop_login_start (or 'npm run login') first."
      );
    }

    if (Date.now() - pending.createdAt > PENDING_LOGIN_MAX_AGE_MS) {
      await this.tokenStore.clearPendingLogin();
      throw new Error(
        "Pending login expired (older than 15 minutes). Please start a new login."
      );
    }

    const parsed = parseAuthorizationCallback(callbackUrlOrCode);
    const receivedState = stateOverride?.trim() || parsed.state;
    if (receivedState && receivedState !== pending.state) {
      throw new Error(
        "OAuth state mismatch between pending login and callback URL. Please start a fresh login."
      );
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: parsed.code,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
      redirect_uri: pending.redirectUri,
    });

    const tokenRes = await this.postTokenForm(pending.tokenEndpoint, form);
    const now = Date.now();
    const stored: StoredTokenData = {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      idToken: tokenRes.id_token,
      expiresAt:
        typeof tokenRes.expires_in === "number"
          ? now + tokenRes.expires_in * 1000
          : undefined,
      clientId: pending.clientId,
      scopes: pending.scopes,
      audiences: pending.audiences,
      updatedAt: now,
    };

    await this.tokenStore.save(stored);
    await this.tokenStore.clearPendingLogin();
    return this.getStatus();
  }

  async importTokens(input: {
    accessToken?: string;
    refreshToken?: string;
  }): Promise<AuthStatusResult> {
    if (!input.accessToken && !input.refreshToken) {
      throw new Error(
        "Provide at least one of 'refreshToken' or 'accessToken'."
      );
    }

    const oidc = await this.configManager.getOidcData();
    const { scopes, audiences } = await this.configManager.getAuthRequirements();
    const now = Date.now();

    if (input.refreshToken && !input.accessToken) {
      const temp: StoredTokenData = {
        accessToken: "",
        refreshToken: input.refreshToken.trim(),
        expiresAt: 0,
        clientId: oidc.client.clientId,
        scopes,
        audiences,
        updatedAt: now,
      };
      await this.tokenStore.save(temp);
      await this.refreshAccessToken();
      return this.getStatus();
    }

    const stored: StoredTokenData = {
      accessToken: input.accessToken!.trim(),
      refreshToken: input.refreshToken?.trim(),
      expiresAt: now + 55 * 60 * 1000,
      clientId: oidc.client.clientId,
      scopes,
      audiences,
      updatedAt: now,
    };
    await this.tokenStore.save(stored);
    return this.getStatus();
  }

  async refreshAccessToken(): Promise<StoredTokenData> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    this.inflightRefresh = this.doRefreshAccessToken().finally(() => {
      this.inflightRefresh = null;
    });
    return this.inflightRefresh;
  }

  private async doRefreshAccessToken(): Promise<StoredTokenData> {
    const existing = await this.tokenStore.load();
    if (!existing?.refreshToken) {
      throw new AuthRequiredError(
        "No refresh token stored. Please authenticate using coop_login_start + coop_login_complete."
      );
    }

    const oidc = await this.configManager.getOidcData();
    const clientId = existing.clientId || oidc.client.clientId;
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: existing.refreshToken,
      client_id: clientId,
    });

    let tokenRes: AuthTokenResponse;
    try {
      tokenRes = await this.postTokenForm(
        oidc.configuration.tokenEndpoint,
        form
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("invalid_grant")) {
        throw new AuthRequiredError(
          `COOP refresh token is invalid, expired, or revoked (invalid_grant). Run 'node dist/cli.js login' (or coop_login_start + coop_login_complete) to sign in again. (${msg})`
        );
      }
      throw err;
    }
    const now = Date.now();
    const updated: StoredTokenData = {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token ?? existing.refreshToken,
      idToken: tokenRes.id_token ?? existing.idToken,
      expiresAt:
        typeof tokenRes.expires_in === "number"
          ? now + tokenRes.expires_in * 1000
          : undefined,
      clientId,
      scopes: existing.scopes ?? [],
      audiences: existing.audiences ?? [],
      updatedAt: now,
    };
    await this.tokenStore.save(updated);
    return updated;
  }

  async refreshIfNeeded(options?: {
    renewBeforeMs?: number;
  }): Promise<RefreshIfNeededResult> {
    const stored = await this.tokenStore.load();
    if (!stored?.refreshToken) {
      return {
        refreshed: false,
        reason: "no_refresh_token",
        status: await this.getStatus(),
      };
    }

    const renewBeforeMs =
      options?.renewBeforeMs ?? DEFAULT_PROACTIVE_RENEW_BEFORE_MS;
    if (
      stored.accessToken &&
      typeof stored.expiresAt === "number" &&
      Date.now() + renewBeforeMs < stored.expiresAt
    ) {
      return {
        refreshed: false,
        reason: "not_due",
        status: await this.getStatus(),
      };
    }

    await this.refreshAccessToken();
    return {
      refreshed: true,
      reason: "refreshed",
      status: await this.getStatus(),
    };
  }

  async getValidAccessToken(forceRefresh = false): Promise<string> {
    const stored = await this.tokenStore.load();
    if (!stored || (!stored.accessToken && !stored.refreshToken)) {
      throw new AuthRequiredError();
    }

    const needsRefresh =
      forceRefresh ||
      !stored.accessToken ||
      (typeof stored.expiresAt === "number" &&
        Date.now() + EXPIRY_SKEW_MS >= stored.expiresAt);

    if (needsRefresh) {
      if (!stored.refreshToken) {
        if (!forceRefresh && stored.accessToken) {
          return stored.accessToken;
        }
        throw new AuthRequiredError(
          "Stored access token has expired and no refresh token is available. Please re-authenticate."
        );
      }
      const refreshed = await this.refreshAccessToken();
      return refreshed.accessToken;
    }

    return stored.accessToken;
  }

  async getStatus(): Promise<AuthStatusResult> {
    const stored = await this.tokenStore.load();
    const pending = await this.tokenStore.loadPendingLogin();
    const hasPendingLogin =
      Boolean(pending) &&
      Date.now() - (pending?.createdAt ?? 0) <= PENDING_LOGIN_MAX_AGE_MS;

    if (!stored || (!stored.accessToken && !stored.refreshToken)) {
      return {
        authenticated: false,
        expiresAt: null,
        isExpired: true,
        hasRefreshToken: false,
        tokenFile: this.tokenStore.tokenFilePath,
        scopes: [],
        audiences: [],
        hasPendingLogin,
      };
    }

    const isExpired =
      typeof stored.expiresAt === "number"
        ? Date.now() >= stored.expiresAt
        : false;

    return {
      authenticated: Boolean(stored.accessToken || stored.refreshToken),
      expiresAt:
        typeof stored.expiresAt === "number"
          ? new Date(stored.expiresAt).toISOString()
          : null,
      isExpired,
      hasRefreshToken: Boolean(stored.refreshToken),
      tokenFile: this.tokenStore.tokenFilePath,
      scopes: stored.scopes ?? [],
      audiences: stored.audiences ?? [],
      hasPendingLogin,
    };
  }

  async hasAnyToken(): Promise<boolean> {
    const stored = await this.tokenStore.load();
    return Boolean(stored?.accessToken || stored?.refreshToken);
  }

  async logout(): Promise<void> {
    await this.tokenStore.clear();
    await this.tokenStore.clearPendingLogin();
  }

  private async postTokenForm(
    tokenEndpoint: string,
    form: URLSearchParams
  ): Promise<AuthTokenResponse> {
    const response = await this.fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });

    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as {
          error?: string;
          error_description?: string;
        };
        if (parsed.error) {
          detail = `${parsed.error}${parsed.error_description ? `: ${parsed.error_description}` : ""}`;
        }
      } catch {
        // Keep trimmed raw text
      }
      throw new Error(
        `COOP OAuth token request failed (${response.status}): ${detail}`
      );
    }

    const parsed = JSON.parse(text) as AuthTokenResponse;
    if (!parsed?.access_token) {
      throw new Error("COOP OAuth token response missing 'access_token'.");
    }
    return parsed;
  }
}
