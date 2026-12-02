import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FakeApi, PDF_BYTES } from "./fakeApi.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));

// Runs the built server as an app would (npm test after npm run build; CI
// builds first). Skipped when dist/ hasn't been built.
describe.skipIf(!existsSync(BIN))("flexfiles-mcp over stdio", () => {
  const api = new FakeApi();
  let dir: string;

  beforeAll(async () => {
    await api.start();
    dir = await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-stdio-"));
    await writeFile(path.join(dir, "report.pdf"), PDF_BYTES);
  });

  afterAll(async () => {
    await api.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("starts, lists tools and converts a file", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", FLEXFILES_API_URL: api.apiUrl, FLEXFILES_API_KEY: api.apiKey },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);
      const result = (await client.callTool({
        name: "convert_file",
        arguments: { action: "compress-pdf", files: [path.join(dir, "report.pdf")] },
      })) as CallToolResult;
      expect(result.isError).toBeFalsy();
      expect(await readFile(path.join(dir, "report_compressed.pdf"))).toEqual(api.resultBytes);
    } finally {
      await client.close();
    }
  });
});
