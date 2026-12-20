#!/usr/bin/env node
// Builds flexfiles-mcp-<version>.mcpb, an MCP Bundle for one-click install in
// Claude Desktop and for directories that list local servers as bundles
// (Smithery). Run after `npm run build`:
//
//   npm run build && node scripts/build-mcpb.mjs
//
// The bundle holds mcpb/manifest.json (its version and tool list filled in
// from package.json and the built server), the icon, dist/, package.json,
// README, LICENSE and the production dependencies.
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, "build", "mcpb");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const output = path.join(root, "build", `flexfiles-mcp-${pkg.version}.mcpb`);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
}

/** The built server's tools (name + first sentence of the description), asked over stdio without a key. */
function listTools() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.FLEXFILES_API_KEY;
    const child = spawn(process.execPath, [path.join(root, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "inherit"] });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("The built server didn't list its tools within 60 s."));
    }, 60_000);
    let buffer = "";
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(
            message.result.tools.map((tool) => ({
              name: tool.name,
              description: (tool.description ?? "").split("\n")[0].replace(/^(.*?\.)\s.*$/, "$1"),
            })),
          );
        }
      }
    });
    child.on("error", reject);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "build-mcpb", version: pkg.version } },
    });
  });
}

const manifest = JSON.parse(await readFile(path.join(root, "mcpb", "manifest.json"), "utf8"));
manifest.version = pkg.version;
manifest.tools = await listTools();

await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await writeFile(path.join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await cp(path.join(root, "mcpb", "icon.png"), path.join(stage, "icon.png"));
await cp(path.join(root, "dist"), path.join(stage, "dist"), { recursive: true, filter: (source) => !source.endsWith(".map") && !source.endsWith(".d.ts") });
for (const file of ["package.json", "package-lock.json", ".npmrc", "README.md", "LICENSE"]) {
  await cp(path.join(root, file), path.join(stage, file));
}
// Production dependencies only; no install scripts run.
run(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"], stage);
await rm(path.join(stage, "package-lock.json"));
await rm(path.join(stage, ".npmrc"));

await rm(output, { force: true });
run(npx, ["-y", "@anthropic-ai/mcpb@latest", "pack", stage, output], root);
console.log(`Built ${path.relative(root, output)} (${manifest.tools.length} tools).`);
