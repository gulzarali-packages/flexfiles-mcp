import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { FlexFilesApiError, type FlexFilesClient } from "./api/client.js";
import type { ToolInfo } from "./api/types.js";
import { actionSummaryLines, type Catalog } from "./catalog.js";
import { VERSION } from "./config.js";
import {
  ConversionRunner,
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  type ConversionOutcome,
  type PollTiming,
  type RunOptions,
} from "./conversion.js";
import { InputFileError } from "./files/local.js";

export const SERVER_NAME = "flexfiles";

const INSTRUCTIONS = `FlexFiles converts, compresses, merges, splits, OCRs and edits PDFs and images.
Use convert_file with the files' local paths (or https links). Results are saved next to the first input file unless save_to names a folder, and the saved paths are returned.
Each tool's settings (passwords, page ranges, formats) go in options; call list_tools with an action to see them.
Long jobs return a conversion_id: call get_conversion later to collect the result.
Needs a FlexFiles API key (Pro or Business plan) in FLEXFILES_API_KEY.`;

const conversionOutputShape = {
  conversionId: z.string(),
  action: z.string().optional(),
  status: z.string().describe("pending, queued, processing, completed or failed"),
  done: z.boolean().describe("true once completed or failed"),
  inputFiles: z.array(z.string()),
  outputCount: z.number().int().nullable().optional(),
  resultUrl: z.string().optional().describe("Signed download link for the (first) output"),
  resultFileName: z.string().optional(),
  zipUrl: z.string().optional().describe("Signed download link for all outputs as one ZIP"),
  zipFileName: z.string().optional(),
  expiresInSeconds: z.number().int().optional(),
  savedFiles: z.array(z.string()).optional().describe("Local paths the result was saved to"),
  resultNotice: z.record(z.string(), z.unknown()).optional().describe("Present when the result is partial or the input was damaged"),
  error: z.string().optional(),
  queuePosition: z.number().int().nullable().optional(),
  estimatedSeconds: z.number().int().nullable().optional(),
  next: z.string().optional().describe("What to do next when the job isn't finished or failed"),
};

function errorResult(error: unknown): CallToolResult {
  const message =
    error instanceof InputFileError || error instanceof FlexFilesApiError
      ? error.message
      : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function guarded(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    return errorResult(error);
  }
}

function describeOutcome(outcome: ConversionOutcome): string {
  const action = outcome.action ?? "The conversion";
  if (outcome.status === "failed") {
    return `${action} failed: ${outcome.error ?? "no reason given"}`;
  }
  if (!outcome.done) {
    const queue = outcome.queuePosition ? ` It's number ${outcome.queuePosition} in the queue.` : "";
    return `${action} is still ${outcome.status} (conversion_id ${outcome.conversionId}).${queue} ${outcome.next ?? ""}`.trim();
  }
  const lines = [`${action} finished.`];
  if (outcome.savedFiles?.length) {
    lines.push(`Saved to: ${outcome.savedFiles.join(", ")}`);
  } else {
    const link = (outcome.outputCount ?? 1) > 1 ? outcome.zipUrl : outcome.resultUrl ?? outcome.zipUrl;
    if (link) lines.push(`Download (link valid ${Math.round((outcome.expiresInSeconds ?? 3600) / 60)} min): ${link}`);
  }
  if ((outcome.outputCount ?? 1) > 1) lines.push(`${outcome.outputCount} output files, delivered as one ZIP.`);
  if (outcome.resultNotice) lines.push(`Note from FlexFiles: ${JSON.stringify(outcome.resultNotice)}`);
  return lines.join("\n");
}

function outcomeResult(outcome: ConversionOutcome): CallToolResult {
  const content: CallToolResult["content"] = [{ type: "text", text: describeOutcome(outcome) }];
  for (const file of outcome.savedFiles ?? []) {
    content.push({ type: "resource_link", uri: pathToFileURL(file).href, name: file.split(/[\\/]/).pop() ?? file });
  }
  if (!outcome.savedFiles?.length && outcome.done && outcome.status === "completed") {
    const useZip = (outcome.outputCount ?? 1) > 1 || !outcome.resultUrl;
    const url = useZip ? outcome.zipUrl : outcome.resultUrl;
    const name = useZip ? outcome.zipFileName : outcome.resultFileName;
    if (url) content.push({ type: "resource_link", uri: url, name: name ?? "FlexFiles result" });
  }
  return { content, structuredContent: { ...outcome } };
}

function progressReporter(extra: { _meta?: { progressToken?: string | number }; sendNotification: (n: never) => Promise<void> }): RunOptions["onProgress"] {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  return async (progress, total, message) => {
    await extra
      .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, total, message } } as never)
      .catch(() => undefined);
  };
}

function toolDetails(tool: ToolInfo): string {
  const lines = [
    `${tool.action} — ${tool.label}: ${tool.summary}`,
    `Files: ${tool.minFiles === tool.maxFiles ? tool.minFiles : `${tool.minFiles}-${tool.maxFiles}`} (${tool.accepts.join(" or ")})${tool.filesHelp ? `. ${tool.filesHelp}` : ""}`,
  ];
  if (!tool.settings.length) lines.push("Settings: none.");
  for (const setting of tool.settings) {
    const parts = [`${setting.key} (${setting.type}${setting.required ? ", required" : ""})`, setting.label];
    if (setting.choices?.length) parts.push(`one of: ${setting.choices.map((choice) => choice.value).join(", ")}`);
    if (setting.default !== undefined) parts.push(`default ${setting.default}`);
    if (setting.help) parts.push(setting.help);
    lines.push(`- ${parts.join(" · ")}`);
  }
  for (const extra of tool.extraFiles ?? []) lines.push(`- ${extra.key} → pass as background_image. ${extra.help ?? ""}`.trim());
  if (tool.settingsHelp) lines.push(tool.settingsHelp);
  return lines.join("\n");
}

export interface CreateServerOptions {
  client: FlexFilesClient;
  catalog: Catalog;
  cwd?: string;
  fetchImpl?: typeof fetch;
  pollTiming?: PollTiming;
}

export function createServer({ client, catalog, cwd, fetchImpl, pollTiming }: CreateServerOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions: INSTRUCTIONS });
  const runner = new ConversionRunner(client, catalog, cwd, fetchImpl, pollTiming);
  const actions = catalog.tools.map((tool) => tool.action) as [string, ...string[]];

  server.registerTool(
    "convert_file",
    {
      title: "Convert file",
      description:
        "Run a FlexFiles tool on local files or https links and save the result locally. " +
        "Originals are never changed. Actions:\n" +
        actionSummaryLines(catalog) +
        "\nSettings go in options (call list_tools with the action to see them).",
      inputSchema: {
        action: z.enum(actions).describe("The FlexFiles tool to run"),
        files: z
          .array(z.string().min(1))
          .min(1)
          .max(10)
          .describe("Local file paths (absolute, or relative to the working directory) or https links, in order"),
        options: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('The tool\'s settings, e.g. {"compressionPreset": "maximum"} or {"password": "..."}'),
        background_image: z.string().optional().describe("remove-background only: local image to use as the new background"),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(`How long to wait for the result before handing back a conversion_id (default ${DEFAULT_WAIT_SECONDS})`),
        save_to: z.string().optional().describe("Folder to save the result in (default: the first input file's folder)"),
        download: z.boolean().optional().describe("Save the result locally (default true); false returns download links only"),
      },
      outputSchema: conversionOutputShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () =>
        outcomeResult(
          await runner.convert(
            {
              action: args.action,
              files: args.files,
              options: args.options,
              backgroundImage: args.background_image,
              waitSeconds: args.wait_seconds,
              saveTo: args.save_to,
              download: args.download,
            },
            { signal: extra.signal, onProgress: progressReporter(extra as never) },
          ),
        ),
      ),
  );

  server.registerTool(
    "get_conversion",
    {
      title: "Get conversion",
      description:
        "Check a conversion started earlier; once it's completed, save the result locally (once) and return the paths and download links.",
      inputSchema: {
        conversion_id: z.string().min(1),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe("Wait up to this long for it to finish (default 0)"),
        save_to: z.string().optional().describe("Folder to save the result in (default: where convert_file would have saved it)"),
        download: z.boolean().optional().describe("Save the result locally (default true)"),
      },
      outputSchema: conversionOutputShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () =>
        outcomeResult(
          await runner.status(
            { conversionId: args.conversion_id, saveTo: args.save_to, download: args.download, waitSeconds: args.wait_seconds },
            { signal: extra.signal, onProgress: progressReporter(extra as never) },
          ),
        ),
      ),
  );

  server.registerTool(
    "list_conversions",
    {
      title: "List conversions",
      description: "List the account's finished conversions, newest first (website and API).",
      inputSchema: {
        status: z.enum(["any", "completed", "failed"]).optional(),
        action: z.enum(actions).optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Default 25"),
        source: z.enum(["any", "api", "web"]).optional().describe("Started through the API, on the website, or either"),
      },
      outputSchema: { conversions: z.array(z.record(z.string(), z.unknown())) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        const conversions = await client.listConversions(args, extra.signal);
        const lines = conversions.map(
          (item) => `${item.conversionId} · ${item.action ?? "?"} · ${item.status} · ${item.completedAt ?? item.createdAt ?? ""}`,
        );
        return {
          content: [{ type: "text", text: lines.length ? lines.join("\n") : "No conversions match." }],
          structuredContent: { conversions: conversions as unknown as Record<string, unknown>[] },
        };
      }),
  );

  server.registerTool(
    "list_tools",
    {
      title: "List FlexFiles tools",
      description: "Show FlexFiles tools: the files each accepts and its settings (names, types, choices, defaults).",
      inputSchema: { action: z.enum(actions).optional().describe("One tool to describe in full; omit for all") },
      outputSchema: { tools: z.array(z.record(z.string(), z.unknown())), source: z.enum(["api", "bundled"]) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      guarded(async () => {
        const tools = args.action ? catalog.tools.filter((tool) => tool.action === args.action) : catalog.tools;
        return {
          content: [{ type: "text", text: tools.map(toolDetails).join("\n\n") }],
          structuredContent: { tools: tools as unknown as Record<string, unknown>[], source: catalog.source },
        };
      }),
  );

  server.registerTool(
    "get_account",
    {
      title: "FlexFiles account",
      description: "Show which FlexFiles account and plan the configured API key uses.",
      inputSchema: {},
      outputSchema: {
        email: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
        plan: z.string().nullable().optional(),
        workspace: z.string().optional(),
        apiKeyName: z.string().nullable().optional(),
        scopes: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_args, extra) =>
      guarded(async () => {
        const account = await client.authCheck(extra.signal);
        const who = account.email ?? account.name ?? account.userId ?? "unknown account";
        const text = `Connected as ${who} · plan ${account.plan ?? "unknown"} · ${account.workspace ?? "personal"} workspace · key "${account.apiKeyName ?? "unnamed"}"`;
        return { content: [{ type: "text", text }], structuredContent: { ...account } };
      }),
  );

  return server;
}
