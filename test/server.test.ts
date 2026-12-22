import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FlexFilesClient } from "../src/api/client.js";
import { loadCatalog } from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { FakeApi, PDF_BYTES, PNG_BYTES } from "./fakeApi.js";

const FAST = { fastMs: 10, slowMs: 20, fastWindowMs: 100 };

describe("FlexFiles MCP server", () => {
  const api = new FakeApi();
  let dir: string;
  let client: Client;

  beforeAll(async () => {
    await api.start();
  });

  afterAll(async () => {
    await api.stop();
  });

  async function connect(
    env: Record<string, string | undefined> = {},
    roots?: () => { uri: string; name?: string }[],
  ): Promise<Client> {
    const config = loadConfig({ FLEXFILES_API_URL: api.apiUrl, FLEXFILES_API_KEY: api.apiKey, ...env });
    const apiClient = new FlexFilesClient(config);
    const server = createServer({ client: apiClient, catalog: await loadCatalog(apiClient), cwd: dir, pollTiming: FAST, env: { ...env } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client({ name: "test", version: "1.0.0" }, roots ? { capabilities: { roots: { listChanged: true } } } : {});
    if (roots) mcpClient.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots() }));
    await mcpClient.connect(clientTransport);
    // Like real apps: once the client has listed the tools, the SDK checks
    // every structuredContent against the tool's output schema.
    await mcpClient.listTools();
    return mcpClient;
  }

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result: CallToolResult) => result.content.map((item) => ("text" in item ? item.text : "")).join("\n");

  beforeEach(async () => {
    // Resolved, as the server reports it: macOS's /var is a link to
    // /private/var, and Windows' temp path may be an 8.3 short name.
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-server-")));
    await writeFile(path.join(dir, "report.pdf"), PDF_BYTES);
    await writeFile(path.join(dir, "second.pdf"), PDF_BYTES);
    await writeFile(path.join(dir, "photo.png"), PNG_BYTES);
    api.requests.length = 0;
    api.nextStatuses = ["queued", "completed"];
    api.nextOutputCount = 1;
    api.nextError = undefined;
    api.createStatus = 202;
    api.toolsAvailable = true;
    api.resultFileName = "report_compressed.pdf";
    api.downloadStatus = 200;
    api.inputName = "report.pdf";
    client = await connect();
  });

  afterEach(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("tells the assistant which folder relative paths are read from", async () => {
    expect(client.getInstructions()).toContain(`Relative file paths are read from ${dir}.`);
    const { tools } = await client.listTools();
    const files = (tools.find((tool) => tool.name === "convert_file")!.inputSchema.properties as Record<string, { description?: string }>).files;
    expect(files!.description).toContain(dir);
  });

  it("offers the file tools and the document request tools, with the API's actions and hints", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "convert_file",
        "get_account",
        "get_conversion",
        "list_conversions",
        "list_tools",
        "list_document_requests",
        "get_document_request",
        "create_document_request",
        "send_document_request",
        "send_document_request_reminder",
        "list_request_templates",
        "find_contact",
      ].sort(),
    );
    const convert = tools.find((tool) => tool.name === "convert_file")!;
    expect((convert.inputSchema.properties as Record<string, { enum?: string[] }>).action!.enum).toHaveLength(29);
    expect(convert.description).toContain("compress-pdf: Make a PDF file smaller.");
    expect(convert.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(convert.outputSchema).toBeDefined();
    expect(client.getInstructions()).toContain("FLEXFILES_API_KEY");
  });

  it("uploads a local file, waits, and saves the result next to it", async () => {
    const result = await call("convert_file", {
      action: "compress-pdf",
      files: ["report.pdf"],
      options: { compressionPreset: "maximum", compressionLevel: 80 },
    });

    expect(result.isError).toBeFalsy();
    const saved = path.join(dir, "report_compressed.pdf");
    expect(result.structuredContent).toMatchObject({ status: "completed", done: true, savedFiles: [saved] });
    expect(await readFile(saved)).toEqual(api.resultBytes);
    expect(result.content).toContainEqual(expect.objectContaining({ type: "resource_link", name: "report_compressed.pdf" }));
    // Saved: the answer names the local file, never the signed download links.
    for (const key of ["resultUrl", "resultFileName", "zipUrl", "zipFileName", "expiresInSeconds"]) {
      expect(result.structuredContent).not.toHaveProperty(key);
    }
    expect(JSON.stringify(result)).not.toContain("/download/");

    const create = api.requests.find((request) => request.method === "POST")!;
    expect(create.headers["x-api-key"]).toBe(api.apiKey);
    expect(create.headers["x-flexfiles-client"]).toMatch(/^mcp-local\/\d+\.\d+\.\d+/);
    const form = Object.assign({}, ...create.form!);
    expect(form.action).toEqual({ value: "compress-pdf" });
    expect(form.compressionPreset).toEqual({ value: "maximum" });
    expect(form.compressionLevel).toEqual({ value: "80" });
    expect(form["files[]"]).toMatchObject({ fileName: "report.pdf", size: PDF_BYTES.length });
    // Before and after sizes, so the assistant can say what it achieved.
    expect(result.structuredContent).toMatchObject({ inputBytes: PDF_BYTES.length, outputBytes: api.resultBytes.length });
    expect(text(result)).toMatch(/^Size: .+ → .+ \((\d+% (smaller|larger)|about the same size)\)\.$/m);
  });

  it("describes every setting of every tool, as directories score them", async () => {
    const { tools } = await client.listTools();
    const missing = tools.flatMap((tool) =>
      Object.entries((tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>)
        .filter(([, schema]) => !schema.description?.trim())
        .map(([name]) => `${tool.name}.${name}`),
    );
    expect(missing).toEqual([]);
  });

  it("names a result after the tool when FlexFiles reuses the input's name", async () => {
    api.resultFileName = "report.pdf";
    const result = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    expect(result.structuredContent).toMatchObject({ savedFiles: [path.join(dir, "report - Compress PDF.pdf")] });
    expect(await readFile(path.join(dir, "report.pdf"))).toEqual(PDF_BYTES);
  });

  it("names a result after the tool when only jpg/jpeg differs from the input", async () => {
    api.resultFileName = "photo.jpeg";
    const result = await call("convert_file", { action: "remove-background", files: ["photo.png"], save_to: "out" });
    expect(result.isError).toBeFalsy();
    // photo.png -> photo.jpeg is a new name; a .jpg input would read as the original.
    await writeFile(path.join(dir, "photo.jpg"), await readFile(path.join(dir, "photo.png")));
    api.inputName = "photo.jpg";
    const again = await call("convert_file", { action: "remove-background", files: ["photo.jpg"], save_to: "out" });
    expect(path.basename((again.structuredContent as { savedFiles: string[] }).savedFiles[0]!)).toMatch(/^photo - .+\.jpeg$/);
  });

  it("asking about a finished conversion again doesn't save a second copy", async () => {
    const first = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    const id = (first.structuredContent as { conversionId: string }).conversionId;
    const again = await call("get_conversion", { conversion_id: id });
    expect((again.structuredContent as { savedFiles: string[] }).savedFiles).toEqual(
      (first.structuredContent as { savedFiles: string[] }).savedFiles,
    );
    // Said as saved before, not as a new file.
    expect(first.structuredContent).not.toHaveProperty("alreadySaved");
    expect(again.structuredContent).toMatchObject({ alreadySaved: true });
    expect(text(again)).toContain("Already saved earlier (no new copy):");
    expect(JSON.stringify(again)).not.toContain("/download/");
    expect((await readdir(dir)).filter((name) => name.startsWith("report_compressed"))).toHaveLength(1);
  });

  it("saves another copy when get_conversion is given another save_to", async () => {
    const first = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    const id = (first.structuredContent as { conversionId: string }).conversionId;
    const copy = await call("get_conversion", { conversion_id: id, save_to: "copies" });
    expect((copy.structuredContent as { savedFiles: string[] }).savedFiles).toEqual([path.join(dir, "copies", "report_compressed.pdf")]);
    expect(copy.structuredContent).not.toHaveProperty("alreadySaved");
    const again = await call("get_conversion", { conversion_id: id, save_to: "copies" });
    expect((again.structuredContent as { savedFiles: string[] }).savedFiles).toEqual([path.join(dir, "copies", "report_compressed.pdf")]);
  });

  it("hands back a conversion_id when the job outlasts wait_seconds, then collects it", async () => {
    api.nextStatuses = ["queued", "processing", "processing", "completed"];
    const started = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"], wait_seconds: 0 });
    expect(started.structuredContent).toMatchObject({ done: false, status: "queued" });
    expect(text(started)).toContain("get_conversion");

    const id = (started.structuredContent as { conversionId: string }).conversionId;
    const finished = await call("get_conversion", { conversion_id: id, wait_seconds: 5 });
    expect(finished.structuredContent).toMatchObject({ status: "completed", savedFiles: [path.join(dir, "report_compressed.pdf")] });
  });

  it("saves several outputs as one ZIP", async () => {
    api.nextOutputCount = 3;
    const result = await call("convert_file", { action: "pdf-to-jpg", files: ["report.pdf"], save_to: "out" });
    expect(result.structuredContent).toMatchObject({ outputCount: 3, savedFiles: [path.join(dir, "out", "FlexFiles_compress.zip")] });
    expect(JSON.stringify(result)).not.toContain("/download/");
    // Not saved: the API's resultUrl is only the first output, so the ZIP alone is offered.
    const links = await call("convert_file", { action: "pdf-to-jpg", files: ["report.pdf"], download: false });
    expect(links.structuredContent).not.toHaveProperty("resultUrl");
    expect(links.structuredContent).not.toHaveProperty("resultFileName");
    expect(links.structuredContent).toMatchObject({ zipUrl: expect.stringContaining("/download/"), zipFileName: "FlexFiles_compress.zip" });
  });

  it("returns links only when download is false", async () => {
    const result = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"], download: false, save_to: "unused" });
    expect((result.structuredContent as { savedFiles?: string[] }).savedFiles).toBeUndefined();
    expect(text(result)).toContain(`${api.url}/download/`);
    expect(result.structuredContent).toMatchObject({ resultUrl: expect.stringContaining("/download/"), expiresInSeconds: 3600 });
    expect(await readdir(dir)).not.toContain("report_compressed.pdf");
    // save_to isn't created when nothing is saved there.
    expect(await readdir(dir)).not.toContain("unused");
  });

  it("checks save_to before uploading: a file, or a folder it can't write to", async () => {
    const onFile = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"], save_to: "second.pdf" });
    expect(onFile.isError).toBe(true);
    expect(text(onFile)).toMatch(/save_to is a file, not a folder/);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = path.join(dir, "locked");
      await mkdir(locked);
      await chmod(locked, 0o555);
      const readOnly = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"], save_to: "locked" });
      await chmod(locked, 0o755);
      expect(readOnly.isError).toBe(true);
      expect(text(readOnly)).toMatch(/Can't write to the folder/);
    }
    expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  describe("allowed folders", () => {
    let elsewhere: string;

    beforeEach(async () => {
      elsewhere = await realpath(await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-elsewhere-")));
      await writeFile(path.join(elsewhere, "private.pdf"), PDF_BYTES);
    });

    afterEach(async () => {
      await rm(elsewhere, { recursive: true, force: true });
    });

    const posts = () => api.requests.filter((request) => request.method === "POST");

    it("refuses files and save_to outside the working folder and document folders, before uploading", async () => {
      const read = await call("convert_file", { action: "compress-pdf", files: [path.join(elsewhere, "private.pdf")] });
      expect(read.isError).toBe(true);
      expect(text(read)).toMatch(/File is outside the folders FlexFiles may use: .*private\.pdf\. Allowed: the working folder, Documents, Downloads and Desktop .*FLEXFILES_ALLOWED_DIRS/);
      const write = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"], save_to: path.join(elsewhere, "out") });
      expect(write.isError).toBe(true);
      expect(text(write)).toMatch(/save_to is outside the folders/);
      const background = await call("convert_file", {
        action: "remove-background",
        files: ["photo.png"],
        background_image: path.join(elsewhere, "private.pdf"),
      });
      expect(text(background)).toMatch(/Background image is outside the folders/);
      expect(posts()).toHaveLength(0);
      expect(await readdir(elsewhere)).toEqual(["private.pdf"]);
    });

    it("uses the folders in FLEXFILES_ALLOWED_DIRS instead, when set", async () => {
      const configured = await connect({ FLEXFILES_ALLOWED_DIRS: elsewhere });
      try {
        const call2 = async (args: Record<string, unknown>) =>
          (await configured.callTool({ name: "convert_file", arguments: args })) as CallToolResult;
        const ok = await call2({ action: "compress-pdf", files: [path.join(elsewhere, "private.pdf")] });
        expect(ok.structuredContent).toMatchObject({ savedFiles: [path.join(elsewhere, "report_compressed.pdf")] });
        const refused = await call2({ action: "compress-pdf", files: ["report.pdf"] });
        expect(text(refused)).toMatch(/outside the folders FlexFiles may use: .*Allowed: the folders in FLEXFILES_ALLOWED_DIRS/);
      } finally {
        await configured.close();
      }
    });

    it("follows the app's roots, plus FLEXFILES_ALLOWED_DIRS, and notices when they change", async () => {
      const project = path.join(dir, "project");
      await mkdir(project);
      await writeFile(path.join(project, "plan.pdf"), PDF_BYTES);
      let roots = [{ uri: pathToFileURL(project).href, name: "project" }];
      const withRoots = await connect({ FLEXFILES_ALLOWED_DIRS: elsewhere }, () => roots);
      const run = async (args: Record<string, unknown>) =>
        (await withRoots.callTool({ name: "convert_file", arguments: args })) as CallToolResult;
      try {
        const inRoot = await run({ action: "compress-pdf", files: ["project/plan.pdf"] });
        expect(inRoot.structuredContent).toMatchObject({ savedFiles: [path.join(project, "report_compressed.pdf")] });
        expect((await run({ action: "compress-pdf", files: [path.join(elsewhere, "private.pdf")] })).isError).toBeFalsy();

        const outsideRoot = await run({ action: "compress-pdf", files: ["report.pdf"] });
        expect(text(outsideRoot)).toMatch(/Allowed: the folders your app shares with this server \(.*project/);

        // Results of a link go to a root when the working folder isn't one.
        const link = await run({ action: "compress-pdf", files: ["https://example.com/big.pdf"] });
        expect((link.structuredContent as { savedFiles: string[] }).savedFiles[0]).toMatch(new RegExp(`^${project.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));

        roots = [{ uri: pathToFileURL(dir).href, name: "all" }];
        await withRoots.sendRootsListChanged();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect((await run({ action: "compress-pdf", files: ["report.pdf"] })).isError).toBeFalsy();
      } finally {
        await withRoots.close();
      }
    });
  });

  it("keeps the links when a finished result can't be saved", async () => {
    api.downloadStatus = 500;
    const result = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "completed", resultUrl: expect.stringContaining("/download/") });
    expect(text(result)).toMatch(/couldn't be saved in .*call get_conversion with conversion_id/s);
  });

  it("reports a failed conversion with FlexFiles' reason", async () => {
    api.nextStatuses = ["failed"];
    api.nextError = "The PDF is password-protected.";
    const result = await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    expect(result.structuredContent).toMatchObject({ status: "failed", error: "The PDF is password-protected." });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("password-protected");
  });

  it("checks settings and files before uploading anything", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ action: "split-pdf", files: ["report.pdf"] }, /split-pdf needs: splitPages/],
      [{ action: "compress-pdf", files: ["report.pdf"], options: { quality: 3 } }, /has no setting "quality"/],
      [{ action: "compress-pdf", files: ["report.pdf"], options: { compressionPreset: "ultra" } }, /one of minimal, balanced, maximum/],
      [{ action: "split-pdf", files: ["report.pdf"], options: { splitPages: "two" } }, /whole number/],
      [{ action: "compress-pdf", files: ["photo.png"] }, /is image, but this tool reads PDF files/],
      [{ action: "merge-pdf", files: ["report.pdf"] }, /2 to 3 file/],
      [{ action: "compress-pdf", files: ["report.pdf"], background_image: "photo.png" }, /doesn't take a background image/],
    ];
    for (const [args, message] of cases) {
      const result = await call("convert_file", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(text(result)).toMatch(message);
    }
    expect(api.requests.filter((request) => request.method === "POST")).toHaveLength(0);
  });

  it("sends JSON settings and the background image the way the API expects", async () => {
    await call("convert_file", {
      action: "add-link-to-pdf",
      files: ["report.pdf"],
      options: { autoLink: false, manualLinks: [{ text: "contact us", url: "https://example.com" }] },
    });
    await call("convert_file", { action: "remove-background", files: ["photo.png"], background_image: "photo.png" });
    const [links, background] = api.requests.filter((request) => request.method === "POST").map((request) => Object.assign({}, ...request.form!));
    expect(links.autoLink).toEqual({ value: "false" });
    expect(links.manualLinks).toEqual({ value: '[{"text":"contact us","url":"https://example.com"}]' });
    expect(background.backgroundType).toEqual({ value: "image" });
    expect(background.backgroundImage).toMatchObject({ fileName: "photo.png" });
  });

  it("passes https links to the API instead of uploading", async () => {
    await call("convert_file", { action: "compress-pdf", files: ["https://example.com/big.pdf"], download: false });
    const form = Object.assign({}, ...api.requests.find((request) => request.method === "POST")!.form!);
    expect(form["fileUrls[]"]).toEqual({ value: "https://example.com/big.pdf" });
    expect(form["files[]"]).toBeUndefined();
  });

  it("passes API rejections through word for word", async () => {
    api.createStatus = 422;
    api.createMessage = "search-and-replace: pageRange is required when pageOption is range.";
    const result = await call("convert_file", {
      action: "search-and-replace",
      files: ["report.pdf"],
      options: { searchText: "a", replaceText: "b", pageOption: "range" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("search-and-replace: pageRange is required when pageOption is range.");
  });

  it("explains a missing or rejected key", async () => {
    const noKey = await connect({ FLEXFILES_API_KEY: "" });
    const result = (await noKey.callTool({ name: "get_account", arguments: {} })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("FLEXFILES_API_KEY");
    await noKey.close();

    const wrongKey = await connect({ FLEXFILES_API_KEY: "ff_wrong" });
    const rejected = (await wrongKey.callTool({ name: "get_account", arguments: {} })) as CallToolResult;
    expect(text(rejected)).toMatch(/Invalid or revoked API key\. Check FLEXFILES_API_KEY/);
    await wrongKey.close();
  });

  it("shows the account, past conversions and tool details", async () => {
    expect(text(await call("get_account"))).toContain("Connected as dev@example.com · plan Pro");
    await call("convert_file", { action: "compress-pdf", files: ["report.pdf"] });
    expect(text(await call("list_conversions", { limit: 5 }))).toMatch(/conv\d+ · compress-pdf · completed/);
    expect(api.requests.some((request) => request.path === "/api/v1/conversions?limit=5")).toBe(true);
    const details = await call("list_tools", { action: "search-and-replace" });
    expect(text(details)).toContain("searchText (string, required)");
    expect(details.structuredContent).toMatchObject({ source: "api" });
  });

  it("falls back to the bundled tool list when the API has no /tools", async () => {
    api.toolsAvailable = false;
    const offline = await connect();
    const result = (await offline.callTool({ name: "list_tools", arguments: {} })) as CallToolResult;
    expect(result.structuredContent).toMatchObject({ source: "bundled" });
    expect((result.structuredContent as { tools: unknown[] }).tools).toHaveLength(29);
    await offline.close();
  });

  it("reports progress to apps that ask for it", async () => {
    api.nextStatuses = ["queued", "processing", "completed"];
    const updates: number[] = [];
    await client.callTool({ name: "convert_file", arguments: { action: "compress-pdf", files: ["report.pdf"] } }, undefined, {
      onprogress: (progress) => updates.push(progress.progress),
    });
    expect(updates.length).toBeGreaterThan(0);
  });
});

describe("loadConfig", () => {
  it("refuses to send the key over plain http to a remote host", () => {
    expect(() => loadConfig({ FLEXFILES_API_URL: "http://api.example.com/api/v1" })).toThrow(/https/);
    expect(loadConfig({ FLEXFILES_API_URL: "http://localhost:3001/api/v1/" }).apiUrl).toBe("http://localhost:3001/api/v1");
    expect(loadConfig({}).apiUrl).toBe("https://api.flexfiles.io/api/v1");
  });
});
