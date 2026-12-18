#!/usr/bin/env node
// flexfiles-mcp: the FlexFiles MCP server over stdio, for Claude Code,
// Claude Desktop, Cursor, VS Code and other local MCP apps.
//
// Nothing is imported until the Node.js version is checked: the server uses
// Node 20 APIs (fs.openAsBlob), and on older Node its modules fail to load
// with a SyntaxError that says nothing about the version.
const MIN_NODE_MAJOR = 20;
const major = Number(process.versions.node.split(".")[0]);

if (major < MIN_NODE_MAJOR) {
  process.stderr.write(
    `flexfiles-mcp needs Node.js ${MIN_NODE_MAJOR} or newer; this is Node.js ${process.versions.node}. ` +
      "Install a current Node.js (https://nodejs.org) and restart your AI app.\n",
  );
  process.exit(1);
} else {
  import("./cli.js").catch((error: unknown) => {
    process.stderr.write(`flexfiles-mcp failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
