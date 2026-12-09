import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response as ExpressResponse } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidGrantError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
const MAX_APPROVAL_ATTEMPTS = 5;

export function tokenFingerprint(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  const da = crypto.createHash("sha256").update(a, "utf8").digest();
  const db = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(da, db);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface PendingAuthRequest {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  scopes: string[];
  codeChallenge: string;
  resource?: string;
  createdAt: number;
  attempts: number;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

interface PersistedTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number; // epoch seconds
  resource: string;
  secretFingerprint: string;
}

interface PersistedOAuthState {
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, PersistedTokenRecord>;
  refreshTokens: Record<string, PersistedTokenRecord>;
}

function emptyState(): PersistedOAuthState {
  return {
    clients: {},
    accessTokens: {},
    refreshTokens: {},
  };
}

export class CoopOAuthProvider
  implements OAuthServerProvider, OAuthRegisteredClientsStore
{
  private readonly masterAccessToken: string;
  private readonly secretFingerprint: string;
  private readonly defaultResourceUrl: URL;
  private readonly stateFilePath: string;
  private state: PersistedOAuthState;
  private readonly pendingAuthRequests = new Map<string, PendingAuthRequest>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: {
    masterAccessToken: string;
    defaultResourceUrl: URL;
    stateFilePath: string;
  }) {
    if (!options.masterAccessToken || options.masterAccessToken.length < 16) {
      throw new Error(
        "MCP_ACCESS_TOKEN must be set and at least 16 characters long."
      );
    }
    this.masterAccessToken = options.masterAccessToken;
    this.secretFingerprint = tokenFingerprint(options.masterAccessToken);
    this.defaultResourceUrl = options.defaultResourceUrl;
    this.stateFilePath = options.stateFilePath;
    this.state = this.loadStateSync();
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this;
  }

  private loadStateSync(): PersistedOAuthState {
    try {
      const raw = fsSync.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedOAuthState>;
      const loaded: PersistedOAuthState = {
        clients: parsed.clients ?? {},
        accessTokens: parsed.accessTokens ?? {},
        refreshTokens: parsed.refreshTokens ?? {},
      };
      this.pruneExpiredTokens(loaded);
      return loaded;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return emptyState();
      }
      throw err;
    }
  }

  private pruneExpiredTokens(target: PersistedOAuthState): void {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [k, v] of Object.entries(target.accessTokens)) {
      if (!v || v.expiresAt <= nowSec) {
        delete target.accessTokens[k];
      }
    }
    for (const [k, v] of Object.entries(target.refreshTokens)) {
      if (!v || v.expiresAt <= nowSec) {
        delete target.refreshTokens[k];
      }
    }
  }

  private persistState(): Promise<void> {
    this.pruneExpiredTokens(this.state);
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`;
    const filePath = this.stateFilePath;
    this.persistChain = this.persistChain.then(async () => {
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpPath, snapshot, { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, filePath);
    });
    return this.persistChain;
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.state.clients[clientId];
  }

  async registerClient(
    clientMetadata: Omit<
      OAuthClientInformationFull,
      "client_id" | "client_id_issued_at"
    >
  ): Promise<OAuthClientInformationFull> {
    const clientId = `coop-client-${crypto.randomBytes(12).toString("hex")}`;
    const issuedAt = Math.floor(Date.now() / 1000);
    const full: OAuthClientInformationFull = {
      ...clientMetadata,
      client_id: clientId,
      client_id_issued_at: issuedAt,
    };
    this.state.clients[clientId] = full;
    await this.persistState();
    return full;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: ExpressResponse
  ): Promise<void> {
    this.pruneMemoryEntries();

    const requestId = crypto.randomBytes(24).toString("base64url");
    const pending: PendingAuthRequest = {
      id: requestId,
      clientId: client.client_id,
      clientName: client.client_name || client.client_id,
      redirectUri: params.redirectUri,
      state: params.state,
      scopes: params.scopes && params.scopes.length > 0 ? params.scopes : ["mcp"],
      codeChallenge: params.codeChallenge,
      resource: params.resource?.href,
      createdAt: Date.now(),
      attempts: 0,
    };
    this.pendingAuthRequests.set(requestId, pending);

    this.renderApprovalPage(res, pending);
  }

  async handleApprovePost(req: Request, res: ExpressResponse): Promise<void> {
    this.pruneMemoryEntries();

    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestId =
      typeof body.auth_request_id === "string" ? body.auth_request_id.trim() : "";
    const action =
      typeof body.action === "string" ? body.action.trim() : "approve";
    const submittedToken =
      typeof body.access_token === "string" ? body.access_token.trim() : "";

    const pending = this.pendingAuthRequests.get(requestId);
    if (!pending) {
      res
        .status(400)
        .setHeader("Cache-Control", "no-store")
        .send(
          renderSimpleMessagePage(
            "Session Expired",
            "This authorization request has expired or was already used. Please retry connecting from Claude."
          )
        );
      return;
    }

    if (action === "deny") {
      this.pendingAuthRequests.delete(requestId);
      const denyUrl = new URL(pending.redirectUri);
      denyUrl.searchParams.set("error", "access_denied");
      denyUrl.searchParams.set("error_description", "Authorization denied");
      if (pending.state) {
        denyUrl.searchParams.set("state", pending.state);
      }
      res.redirect(302, denyUrl.href);
      return;
    }

    if (
      !submittedToken ||
      !timingSafeTokenEqual(submittedToken, this.masterAccessToken)
    ) {
      pending.attempts += 1;
      if (pending.attempts >= MAX_APPROVAL_ATTEMPTS) {
        this.pendingAuthRequests.delete(requestId);
        const failUrl = new URL(pending.redirectUri);
        failUrl.searchParams.set("error", "access_denied");
        failUrl.searchParams.set(
          "error_description",
          "Too many invalid access token attempts"
        );
        if (pending.state) {
          failUrl.searchParams.set("state", pending.state);
        }
        res.redirect(302, failUrl.href);
        return;
      }

      this.renderApprovalPage(
        res,
        pending,
        `Invalid MCP Access Token (${MAX_APPROVAL_ATTEMPTS - pending.attempts} attempt(s) left).`,
        401
      );
      return;
    }

    this.pendingAuthRequests.delete(requestId);
    const code = crypto.randomBytes(32).toString("base64url");
    this.authCodes.set(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource ?? this.defaultResourceUrl.href,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (pending.state) {
      redirectUrl.searchParams.set("state", pending.state);
    }
    res.redirect(302, redirectUrl.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const record = this.authCodes.get(authorizationCode);
    if (
      !record ||
      record.clientId !== client.client_id ||
      record.expiresAt <= Date.now()
    ) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const record = this.authCodes.get(authorizationCode);
    if (
      !record ||
      record.clientId !== client.client_id ||
      record.expiresAt <= Date.now()
    ) {
      this.authCodes.delete(authorizationCode);
      throw new InvalidGrantError("Invalid or expired authorization code");
    }

    if (redirectUri && redirectUri !== record.redirectUri) {
      throw new InvalidGrantError("redirect_uri mismatch");
    }

    this.authCodes.delete(authorizationCode);
    const effectiveResource = resource?.href ?? record.resource;
    return this.mintAndPersistTokens(
      client.client_id,
      record.scopes,
      effectiveResource
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const nowSec = Math.floor(Date.now() / 1000);
    const existing = this.state.refreshTokens[refreshToken];
    if (
      !existing ||
      existing.clientId !== client.client_id ||
      existing.expiresAt <= nowSec ||
      existing.secretFingerprint !== this.secretFingerprint
    ) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }

    delete this.state.refreshTokens[refreshToken];
    const effectiveScopes =
      scopes && scopes.length > 0 ? scopes : existing.scopes;
    const effectiveResource = resource?.href ?? existing.resource;
    return this.mintAndPersistTokens(
      client.client_id,
      effectiveScopes,
      effectiveResource
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Direct static Bearer token (MCP_ACCESS_TOKEN)
    if (timingSafeTokenEqual(token, this.masterAccessToken)) {
      return {
        token,
        clientId: "static-bearer",
        scopes: ["mcp"],
        expiresAt: nowSec + 3600,
        resource: this.defaultResourceUrl,
      };
    }

    // 2. OAuth 2.1 issued access token
    const record = this.state.accessTokens[token];
    if (
      !record ||
      record.expiresAt <= nowSec ||
      record.secretFingerprint !== this.secretFingerprint
    ) {
      throw new InvalidTokenError("Invalid or expired access token");
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource: new URL(record.resource),
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    let changed = false;
    const accessRec = this.state.accessTokens[request.token];
    if (accessRec && accessRec.clientId === client.client_id) {
      delete this.state.accessTokens[request.token];
      changed = true;
    }
    const refreshRec = this.state.refreshTokens[request.token];
    if (refreshRec && refreshRec.clientId === client.client_id) {
      delete this.state.refreshTokens[request.token];
      changed = true;
    }
    if (changed) {
      await this.persistState();
    }
  }

  private async mintAndPersistTokens(
    clientId: string,
    scopes: string[],
    resource: string
  ): Promise<OAuthTokens> {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = crypto.randomBytes(32).toString("base64url");
    const refreshToken = crypto.randomBytes(32).toString("base64url");

    this.state.accessTokens[accessToken] = {
      clientId,
      scopes,
      expiresAt: nowSec + ACCESS_TOKEN_TTL_SEC,
      resource,
      secretFingerprint: this.secretFingerprint,
    };
    this.state.refreshTokens[refreshToken] = {
      clientId,
      scopes,
      expiresAt: nowSec + REFRESH_TOKEN_TTL_SEC,
      resource,
      secretFingerprint: this.secretFingerprint,
    };

    await this.persistState();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private pruneMemoryEntries(): void {
    const now = Date.now();
    for (const [id, req] of this.pendingAuthRequests.entries()) {
      if (now - req.createdAt > PENDING_AUTH_TTL_MS) {
        this.pendingAuthRequests.delete(id);
      }
    }
    for (const [code, rec] of this.authCodes.entries()) {
      if (rec.expiresAt <= now) {
        this.authCodes.delete(code);
      }
    }
  }

  private renderApprovalPage(
    res: ExpressResponse,
    pending: PendingAuthRequest,
    errorMsg?: string,
    statusCode = 200
  ): void {
    res.status(statusCode);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'"
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize COOP MCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; max-width: 420px; width: 100%; padding: 24px; box-shadow: 0 10px 30px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
    .client { background: #0f172a; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin: 14px 0; border: 1px solid #334155; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 15px; }
    .error { background: #7f1d1d; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin: 12px 0; }
    .actions { display: flex; gap: 10px; margin-top: 16px; }
    button { flex: 1; padding: 10px 14px; border: none; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
    .approve { background: #22c55e; color: #052e16; }
    .deny { background: #334155; color: #e2e8f0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize COOP Discounts MCP</h1>
    <p>An application is requesting access to your COOP Discounts MCP server.</p>
    <div class="client"><strong>Client:</strong> ${escapeHtml(pending.clientName)}</div>
    ${errorMsg ? `<div class="error">${escapeHtml(errorMsg)}</div>` : ""}
    <form method="POST" action="/authorize/approve">
      <input type="hidden" name="auth_request_id" value="${escapeHtml(pending.id)}">
      <label for="access_token">MCP Access Token (your server secret, not your COOP password)</label>
      <input id="access_token" name="access_token" type="password" autocomplete="current-password" required autofocus>
      <div class="actions">
        <button class="deny" type="submit" name="action" value="deny" formnovalidate>Deny</button>
        <button class="approve" type="submit" name="action" value="approve">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;

    res.send(html);
  }
}

function renderSimpleMessagePage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;padding:32px;background:#0f172a;color:#e2e8f0;">
  <h2>${escapeHtml(title)}</h2>
  <p>${escapeHtml(message)}</p>
</body>
</html>`;
}
