#!/usr/bin/env node
// flexfiles-mcp: the FlexFiles MCP server over stdio, for Claude Code,
// Claude Desktop, Cursor, VS Code and other local MCP apps.
//
// stdout carries the MCP protocol, so everything else goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { FlexFilesClient } from "./api/client.js";
import { loadCatalog } from "./catalog.js";
import { loadConfig, VERSION } from "./config.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  if (process.argv.includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const config = loadConfig();
  const client = new FlexFilesClient(config);
  const catalog = await loadCatalog(client);
  const server = createServer({ client, catalog });
  await server.connect(new StdioServerTransport());
  process.stderr.write(
    `flexfiles-mcp ${VERSION} ready (${catalog.tools.length} tools from ${catalog.source === "api" ? client.apiHost : "the bundled list"}` +
      `${config.apiKey ? "" : "; FLEXFILES_API_KEY is not set, so conversions will ask for it"}).\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`flexfiles-mcp failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
