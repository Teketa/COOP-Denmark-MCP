import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  AuthRequiredError,
  CoopAuthManager,
  DEFAULT_PROACTIVE_RENEW_BEFORE_MS,
  TokenStore,
  type RefreshIfNeededResult,
} from "./auth.js";
import { AppConfigManager, loadRuntimeSettings } from "./config.js";
import { CoopApiClient } from "./coop-client.js";
import { CoopOAuthProvider } from "./http-auth.js";
import { createCoopMcpServer, type CoopMcpDependencies } from "./server.js";

export interface HttpMcpAppOptions {
  accessToken: string;
  publicUrl?: string;
  host?: string;
  stateFilePath?: string;
  allowedHosts?: string[];
  deps?: CoopMcpDependencies;
}

export interface HttpMcpAppResult {
  app: Express;
  authManager: CoopAuthManager;
  oauthProvider: CoopOAuthProvider;
  publicUrl: URL;
  mcpResourceUrl: URL;
}

export interface TokenKeepAliveOptions {
  intervalMs?: number;
  renewBeforeMs?: number;
  initialDelayMs?: number;
  log?: (message: string) => void;
}

export interface TokenKeepAliveHandle {
  stop(): void;
  checkOnce(): Promise<RefreshIfNeededResult | null>;
}

const DEFAULT_KEEPALIVE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_KEEPALIVE_INITIAL_DELAY_MS = 30 * 1000; // 30 seconds

export function startTokenKeepAlive(
  authManager: Pick<CoopAuthManager, "refreshIfNeeded">,
  options?: TokenKeepAliveOptions
): TokenKeepAliveHandle {
  const intervalMs = options?.intervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  const renewBeforeMs =
    options?.renewBeforeMs ?? DEFAULT_PROACTIVE_RENEW_BEFORE_MS;
  const initialDelayMs =
    options?.initialDelayMs ?? DEFAULT_KEEPALIVE_INITIAL_DELAY_MS;
  const log = options?.log ?? ((msg: string) => console.error(msg));

  let stopped = false;

  const checkOnce = async (): Promise<RefreshIfNeededResult | null> => {
    if (stopped) return null;
    try {
      const result = await authManager.refreshIfNeeded({ renewBeforeMs });
      if (result.refreshed) {
        log(
          `[coop-mcp] Proactively refreshed COOP access token (new expiresAt: ${result.status.expiresAt ?? "unknown"})`
        );
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof AuthRequiredError) {
        log(`[coop-mcp] Background COOP token refresh requires re-login: ${message}`);
      } else {
        log(
          `[coop-mcp] Background COOP token refresh failed (will retry): ${message}`
        );
      }
      return null;
    }
  };

  const initialTimer = setTimeout(() => {
    void checkOnce();
  }, initialDelayMs);
  initialTimer.unref();

  const recurringTimer = setInterval(() => {
    void checkOnce();
  }, intervalMs);
  recurringTimer.unref();

  return {
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(recurringTimer);
    },
    checkOnce,
  };
}

function methodNotAllowed(_req: Request, res: Response): void {
  res.setHeader("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed. Use POST /mcp for stateless Streamable HTTP.",
    },
    id: null,
  });
}

export function createHttpMcpApp(
  options: HttpMcpAppOptions
): HttpMcpAppResult {
  const accessToken = options.accessToken?.trim();
  if (!accessToken || accessToken.length < 16) {
    throw new Error(
      "MCP_ACCESS_TOKEN is required and must be at least 16 characters long."
    );
  }

  const settings = options.deps?.settings ?? loadRuntimeSettings();
  const fetchImpl = options.deps?.fetchImpl ?? fetch;
  const configManager =
    options.deps?.configManager ??
    new AppConfigManager({
      baseUrl: settings.apiBaseUrl,
      fetchImpl,
    });
  const tokenStore = new TokenStore(settings.tokenFile);
  const authManager =
    options.deps?.authManager ??
    new CoopAuthManager({
      configManager,
      tokenStore,
      fetchImpl,
    });
  const apiClient =
    options.deps?.apiClient ??
    new CoopApiClient({
      configManager,
      authManager,
      fetchImpl,
    });

  const sharedDeps: CoopMcpDependencies = {
    settings,
    configManager,
    authManager,
    apiClient,
    fetchImpl,
  };

  const publicUrl = new URL(options.publicUrl || "https://coop.example.com");
  const mcpResourceUrl = new URL("/mcp", publicUrl);
  const stateFilePath =
    options.stateFilePath ||
    path.join(path.dirname(settings.tokenFile), "oauth-state.json");

  const allowedHosts = [
    ...new Set([
      publicUrl.hostname,
      "localhost",
      "127.0.0.1",
      "[::1]",
      ...(options.allowedHosts ?? []),
    ]),
  ];

  const app = createMcpExpressApp({
    host: options.host ?? "0.0.0.0",
    allowedHosts,
  });

  // Trust Cloudflare Tunnel / reverse proxy headers (X-Forwarded-For, X-Forwarded-Proto)
  app.set("trust proxy", 1);

  const oauthProvider = new CoopOAuthProvider({
    masterAccessToken: accessToken,
    defaultResourceUrl: mcpResourceUrl,
    stateFilePath,
  });

  // Public health check for Docker / Unraid / Cloudflare monitoring
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "coop-mcp" });
  });

  // Mount approval form submission BEFORE mcpAuthRouter so /authorize router does not intercept it
  const approveLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.post(
    "/authorize/approve",
    approveLimiter,
    express.urlencoded({ extended: false }),
    async (req, res) => {
      try {
        await oauthProvider.handleApprovePost(req, res);
      } catch (err) {
        console.error("Error in /authorize/approve:", err);
        if (!res.headersSent) {
          res.status(500).send("Internal Server Error");
        }
      }
    }
  );

  // OAuth 2.1 metadata, Dynamic Client Registration, /authorize, /token, /revoke
  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: publicUrl,
      baseUrl: publicUrl,
      resourceServerUrl: mcpResourceUrl,
      scopesSupported: ["mcp"],
      resourceName: "COOP Denmark Discounts MCP",
    })
  );

  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpResourceUrl),
    expectedResource: mcpResourceUrl,
  });

  app.post("/mcp", bearerAuth, async (req, res) => {
    const mcpServer = createCoopMcpServer(sharedDeps);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("Error handling /mcp request:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", bearerAuth, methodNotAllowed);
  app.delete("/mcp", bearerAuth, methodNotAllowed);

  return {
    app,
    authManager,
    oauthProvider,
    publicUrl,
    mcpResourceUrl,
  };
}

async function startServer(): Promise<void> {
  const accessToken = process.env.MCP_ACCESS_TOKEN?.trim() || "";
  const publicUrl =
    process.env.MCP_PUBLIC_URL?.trim() || "https://coop.example.com";
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const port = Number.parseInt(process.env.PORT?.trim() || "3000", 10);
  const stateFilePath = process.env.MCP_STATE_FILE?.trim() || undefined;
  const allowedHosts = (process.env.MCP_ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const { app, authManager, mcpResourceUrl } = createHttpMcpApp({
    accessToken,
    publicUrl,
    host,
    stateFilePath,
    allowedHosts,
  });

  const server = app.listen(port, host, () => {
    console.error(
      `coop-mcp HTTP server listening on http://${host}:${port} (public MCP endpoint: ${mcpResourceUrl.href})`
    );
  });

  const keepAlive =
    process.env.COOP_KEEPALIVE_DISABLED?.trim().toLowerCase() === "true"
      ? null
      : startTokenKeepAlive(authManager);

  const shutdown = (signal: string) => {
    console.error(`Received ${signal}, shutting down coop-mcp HTTP server...`);
    keepAlive?.stop();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error(
      "Failed to start coop-mcp HTTP server:",
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  });
}
