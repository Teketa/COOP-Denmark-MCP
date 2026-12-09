#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCoopMcpServer } from "./server.js";

async function main(): Promise<void> {
  const server = createCoopMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error in coop-mcp server:", err);
  process.exit(1);
});
