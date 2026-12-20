import { stdout as output } from "node:process";
import { CoopAuthManager, TokenStore } from "./auth.js";
import { AppConfigManager, loadRuntimeSettings } from "./config.js";
import { CoopApiClient } from "./coop-client.js";
import { renderStatusCard, runLoginTui } from "./login-tui.js";

async function runCli(): Promise<void> {
  const cmd = process.argv[2] || "status";
  const wantJson = process.argv.includes("--json");
  const settings = loadRuntimeSettings();
  const configManager = new AppConfigManager({ baseUrl: settings.apiBaseUrl });
  const tokenStore = new TokenStore(settings.tokenFile);
  const authManager = new CoopAuthManager({ configManager, tokenStore });
  const apiClient = new CoopApiClient({ configManager, authManager });

  if (cmd === "login") {
    await runLoginTui({
      authManager,
      preferredChains: settings.preferredChains,
    });
    return;
  }

  if (cmd === "status") {
    const status = await authManager.getStatus();
    if (!wantJson && output.isTTY) {
      const color = Boolean(output.isTTY) && !process.env.NO_COLOR;
      const width = Math.min(Math.max(output.columns || 78, 60), 84);
      console.log("");
      console.log(
        renderStatusCard(status, settings.preferredChains, width, color)
      );
      console.log("");
    } else {
      console.log(
        JSON.stringify(
          {
            ...status,
            preferredChains: settings.preferredChains,
          },
          null,
          2
        )
      );
    }
    return;
  }

  if (cmd === "refresh") {
    await authManager.refreshAccessToken();
    const status = await authManager.getStatus();
    if (!wantJson && output.isTTY) {
      const color = Boolean(output.isTTY) && !process.env.NO_COLOR;
      const width = Math.min(Math.max(output.columns || 78, 60), 84);
      const okMsg = color
        ? "\x1b[1;32m✔ COOP access token refreshed successfully!\x1b[0m"
        : "✔ COOP access token refreshed successfully!";
      console.log(`\n${okMsg}\n`);
      console.log(
        renderStatusCard(status, settings.preferredChains, width, color)
      );
      console.log("");
    } else {
      console.log(
        JSON.stringify(
          {
            refreshed: true,
            ...status,
            preferredChains: settings.preferredChains,
          },
          null,
          2
        )
      );
    }
    return;
  }

  if (cmd === "chains") {
    const chains = await apiClient.getChains();
    console.log(
      JSON.stringify(
        chains.map((c) => ({
          id: c.id,
          name: c.name,
          rank: c.displayOrder ?? c.rank ?? null,
        })),
        null,
        2
      )
    );
    return;
  }

  console.error(
    `Unknown command '${cmd}'. Usage: login | status [--json] | refresh [--json] | chains`
  );
  process.exit(1);
}

runCli().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
