import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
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
import {
  ALLOWED_DIRS_ENV,
  allowedDirectories,
  configuredAllowedDirs,
  parseAllowedDirs,
  rootsToDirs,
  type AllowedDirectories,
  type AllowedDirsProvider,
} from "./files/access.js";
import { InputFileError } from "./files/local.js";
import { RequestInputError, describeRequestDetail, requestLine, resolveFolder, resolveTemplate } from "./requests.js";
import { localTimeZone } from "./util.js";

export const SERVER_NAME = "flexfiles";

const INSTRUCTIONS = `FlexFiles converts, compresses, merges, splits, OCRs and edits PDFs and images.
Use convert_file with the files' local paths (or https links). Results are saved next to the first input file unless save_to names a folder, and the saved paths are returned.
Local files and save_to must be inside the folders the app shares with this server (its roots), else the folders in ${ALLOWED_DIRS_ENV}, else Documents, Downloads, Desktop and the working folder (unless that's the home folder); paths elsewhere are refused, so prefer absolute paths such as ~/Documents/report.pdf.
Each tool's settings (passwords, page ranges, formats) go in options; call list_tools with an action to see them.
Long jobs return a conversion_id: call get_conversion later to collect the result.
Document requests ask people (clients, candidates) for files through a private upload link: list_document_requests and get_document_request show who has sent what; create_document_request only saves a draft and emails no one. send_document_request and send_document_request_reminder email people, so confirm the recipients and wording with the user before calling them. They need a key with document request access.
Needs a FlexFiles API key (Pro or Business plan) in FLEXFILES_API_KEY.`;

const conversionOutputShape = {
  conversionId: z.string(),
  action: z.string().optional(),
  status: z.string().describe("pending, queued, processing, completed or failed"),
  done: z.boolean().describe("true once completed or failed"),
  inputFiles: z.array(z.string()),
  outputCount: z.number().int().nullable().optional(),
  resultUrl: z.string().optional().describe("Signed download link for the output; only when the result wasn't saved locally"),
  resultFileName: z.string().optional(),
  zipUrl: z.string().optional().describe("Signed download link for all outputs as one ZIP; only when the result wasn't saved locally"),
  zipFileName: z.string().optional(),
  expiresInSeconds: z.number().int().optional(),
  savedFiles: z.array(z.string()).optional().describe("Local paths the result was saved to"),
  alreadySaved: z.boolean().optional().describe("true when savedFiles were saved by an earlier call, so nothing new was written"),
  resultNotice: z.record(z.string(), z.unknown()).optional().describe("Present when the result is partial or the input was damaged"),
  error: z.string().optional(),
  queuePosition: z.number().int().nullable().optional(),
  estimatedSeconds: z.number().int().nullable().optional(),
  inputBytes: z.number().int().optional().describe("Total size of the local input files"),
  outputBytes: z.number().int().optional().describe("Size of the saved result"),
  next: z.string().optional().describe("What to do next when the job isn't finished or failed"),
};

const accountOutputShape = {
  userId: z.string().optional(),
  email: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  plan: z.string().nullable().optional(),
  workspace: z.string().optional(),
  apiKeyName: z.string().nullable().optional(),
  scopes: z.array(z.string()).optional(),
};

const requestDetailShape = {
  request: z.record(z.string(), z.unknown()),
  recipients: z.array(z.record(z.string(), z.unknown())),
  matrix: z.record(z.string(), z.unknown()),
};

// Claude Desktop and Claude Code hand the model structuredContent rather than
// the text, so what the text says about a new request is repeated here.
const createRequestOutputShape = {
  ...requestDetailShape,
  folderPath: z.string().optional().describe("The folder people's files are saved in"),
  summary: z.string().optional().describe("Whether it was sent or saved as a draft, where files go, and what the user can do next"),
};

/**
 * Keeps only the fields an output schema declares. Apps that validate results
 * (the SDK client does once it has listed the tools) reject any other field,
 * and the API may add fields at any time.
 */
function fitToShape(shape: Record<string, unknown>, value: object): Record<string, unknown> {
  const source = value as Record<string, unknown>;
  const fitted: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    if (source[key] !== undefined) fitted[key] = source[key];
  }
  return fitted;
}

function errorResult(error: unknown): CallToolResult {
  const message =
    error instanceof InputFileError || error instanceof FlexFilesApiError || error instanceof RequestInputError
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
    lines.push(`${outcome.alreadySaved ? "Already saved earlier (no new copy)" : "Saved to"}: ${outcome.savedFiles.join(", ")}`);
    if (outcome.inputBytes && outcome.outputBytes !== undefined) lines.push(sizeChange(outcome.inputBytes, outcome.outputBytes));
  } else {
    const link = (outcome.outputCount ?? 1) > 1 ? outcome.zipUrl : outcome.resultUrl ?? outcome.zipUrl;
    if (link) lines.push(`Download (link valid ${Math.round((outcome.expiresInSeconds ?? 3600) / 60)} min): ${link}`);
  }
  if ((outcome.outputCount ?? 1) > 1) lines.push(`${outcome.outputCount} output files, delivered as one ZIP.`);
  if (outcome.resultNotice) lines.push(`Note from FlexFiles: ${JSON.stringify(outcome.resultNotice)}`);
  if (outcome.next) lines.push(outcome.next);
  return lines.join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** "Size: 238 KB → 196 KB (18% smaller)", so the assistant can say what a compression achieved. */
export function sizeChange(inputBytes: number, outputBytes: number): string {
  const change = Math.round((1 - outputBytes / inputBytes) * 100);
  const words = change > 0 ? `${change}% smaller` : change < 0 ? `${-change}% larger` : "about the same size";
  return `Size: ${formatBytes(inputBytes)} → ${formatBytes(outputBytes)} (${words}).`;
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
  // A failed conversion is a failed tool run (MCP: isError), so apps and the
  // model treat it as an error; the details stay in structuredContent.
  return {
    content,
    structuredContent: fitToShape(conversionOutputShape, outcome),
    ...(outcome.status === "failed" ? { isError: true } : {}),
  };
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
  /** Where FLEXFILES_ALLOWED_DIRS is read from (default process.env). */
  env?: NodeJS.ProcessEnv;
}

const ROOTS_TIMEOUT_MS = 10_000;

/**
 * The folders files may be read from and saved to: the app's roots (asked
 * for once, again after it says they changed) plus FLEXFILES_ALLOWED_DIRS;
 * without roots, FLEXFILES_ALLOWED_DIRS or the default folders.
 */
function allowedDirsProvider(server: McpServer, cwd: string, env: NodeJS.ProcessEnv): AllowedDirsProvider {
  const extra = parseAllowedDirs(env[ALLOWED_DIRS_ENV], cwd) ?? [];
  let fromRoots: Promise<AllowedDirectories | undefined> | undefined;
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    fromRoots = undefined;
  });

  const loadRoots = async (): Promise<AllowedDirectories | undefined> => {
    if (!server.server.getClientCapabilities()?.roots) return undefined;
    const { roots } = await server.server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS });
    const dirs = rootsToDirs(roots);
    return dirs.length ? allowedDirectories("roots", [...dirs, ...extra]) : undefined;
  };

  return async () => {
    fromRoots ??= loadRoots();
    try {
      const roots = await fromRoots;
      if (roots) return roots;
    } catch (error) {
      // Asked again next time; meanwhile the same folders as an app
      // without roots.
      fromRoots = undefined;
      process.stderr.write(`flexfiles-mcp: couldn't list the app's roots (${error instanceof Error ? error.message : String(error)}).\n`);
    }
    return configuredAllowedDirs(env, cwd);
  };
}

export function createServer({ client, catalog, cwd, fetchImpl, pollTiming, env = process.env }: CreateServerOptions): McpServer {
  // Apps rarely say where they started the server; without this, assistants
  // went looking for files with shell commands before using a plain name.
  const workingFolder = cwd ?? process.cwd();
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    { instructions: `${INSTRUCTIONS}\nRelative file paths are read from ${workingFolder}.` },
  );
  const allowedDirs = allowedDirsProvider(server, workingFolder, env);
  const runner = new ConversionRunner(client, catalog, workingFolder, fetchImpl, pollTiming, allowedDirs);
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
          .describe(`Local file paths (absolute, or relative to ${workingFolder}) or https links, in order`),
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
        "Check a conversion started earlier; once it's completed, save the result locally (once) and return the saved paths " +
        "(download links only when download is false or the result couldn't be saved).",
      inputSchema: {
        conversion_id: z.string().min(1).describe("The conversion_id that convert_file or list_conversions returned"),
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
      description: "List the account's finished conversions, newest first (website and API, across the workspaces the key's owner has).",
      inputSchema: {
        status: z.enum(["any", "completed", "failed"]).optional().describe("Finished ones only (default completed), failed ones (with the reason), or both"),
        action: z.enum(actions).optional().describe("Only conversions with this FlexFiles tool"),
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
      outputSchema: accountOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_args, extra) =>
      guarded(async () => {
        const account = await client.authCheck(extra.signal);
        const who = account.email ?? account.name ?? account.userId ?? "unknown account";
        const text = `Connected as ${who} · plan ${account.plan ?? "unknown"} · ${account.workspace ?? "personal"} workspace · key "${account.apiKeyName ?? "unnamed"}"`;
        return { content: [{ type: "text", text }], structuredContent: fitToShape(accountOutputShape, account) };
      }),
  );

  registerDocumentRequestTools(server, client);

  return server;
}

const REQUEST_STATUSES = ["any", "open", "draft", "completed", "cancelled", "expired"] as const;

// What a new document request is made of. create_document_request saves it as
// a draft; send_document_request emails it, and is marked destructive so apps
// that ask before such tools ask the user first.
const newRequestInputShape = {
  folder: z.string().min(1).describe('Where their files are saved: a folder id, path ("Clients / Acme") or name'),
  template: z.string().optional().describe("A template id or name (see list_request_templates)"),
  items: z.array(z.string().min(1)).max(50).optional().describe('Documents to ask for when there is no template, e.g. ["Bank statements", "ID"]'),
  recipients: z
    .array(
      z.object({
        name: z.string().optional().describe("Their name, used in the email greeting"),
        email: z.string().optional().describe("Where the upload link is emailed"),
        contact_id: z.string().optional().describe("A contact from find_contact, instead of name and email"),
      }),
    )
    .min(1)
    .max(50)
    .describe("Who to ask: each gets their own private upload link"),
  title: z.string().optional().describe("Shown to recipients; required without a template, else defaults to the template's"),
  message: z.string().optional().describe("A note shown in the email and on the upload page; {firstName} is replaced with each person's first name"),
  due_at: z.string().optional().describe("ISO date (the end of that day in the user's time zone) or date-time"),
  save_as_contacts: z.boolean().optional().describe("Also save new recipients as contacts (default false)"),
};

type NewRequestArgs = z.infer<z.ZodObject<typeof newRequestInputShape>>;

const DRAFTS_PLACE = "FlexFiles (Workspace > Requests)";

/** Creates a document request: a draft that emails no one, or sent to every recipient when send is true. */
async function createDocumentRequest(
  client: FlexFilesClient,
  args: NewRequestArgs,
  send: boolean,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const items = (args.items ?? []).map((label) => label.trim()).filter(Boolean);
  if (!args.template && !items.length) {
    throw new RequestInputError("Give a template, or the items (documents) to ask for.");
  }
  const recipients = args.recipients.map((r, index) => {
    if (r.contact_id) return { contactId: r.contact_id };
    if (!r.email?.trim()) throw new RequestInputError(`Recipient ${index + 1} needs an email or a contact_id.`);
    return { name: r.name?.trim() || undefined, email: r.email.trim(), saveAsContact: Boolean(args.save_as_contacts) };
  });
  const folder = await resolveFolder(client, args.folder, signal);
  const template = args.template ? await resolveTemplate(client, args.template, signal) : undefined;
  const detail = await client.createDocumentRequest(
    {
      folderId: folder.id,
      templateId: template?.id,
      title: args.title?.trim() || undefined,
      message: args.message?.trim() || undefined,
      items: items.length ? items.map((label) => ({ type: "file" as const, label, required: true })) : undefined,
      recipients,
      dueAt: args.due_at?.trim() || undefined,
      // A bare due date ends at midnight where the user is, and the
      // emails and upload page show the same day.
      timezone: localTimeZone(),
      send,
      source: "mcp",
    },
    signal,
  );
  const sent = detail.request.status === "sent";
  const head = sent
    ? `Sent "${detail.request.title}" to ${detail.recipients.length} ${detail.recipients.length === 1 ? "person" : "people"}; files go to ${folder.path}.`
    : `Saved "${detail.request.title}" as a draft (not sent); files will go to ${folder.path}. The user can review and send it in ${DRAFTS_PLACE}.`;
  return {
    content: [{ type: "text", text: `${head}\n${describeRequestDetail(detail)}` }],
    structuredContent: { ...fitToShape(requestDetailShape, detail), folderPath: folder.path, summary: head },
  };
}

/**
 * FlexFiles keeps a request it couldn't send (plan limits, a past due date)
 * as a draft and says which; passing that on stops a retry making a second one.
 */
function withKeptDraft(error: unknown): unknown {
  if (!(error instanceof FlexFilesApiError)) return error;
  const draftId = (error.data as { draftId?: unknown } | null | undefined)?.draftId;
  if (typeof draftId !== "string" || !draftId) return error;
  return new FlexFilesApiError(
    `${error.message}\nIt wasn't sent: FlexFiles kept it as a draft (${draftId}) that the user can fix and send in ${DRAFTS_PLACE}.`,
    error.status,
    error.retryAfterSeconds,
    error.data,
  );
}

function registerDocumentRequestTools(server: McpServer, client: FlexFilesClient): void {
  server.registerTool(
    "list_document_requests",
    {
      title: "List document requests",
      description:
        "List the workspace's document requests (files asked of clients or others), most recently active first: each " +
        "request's id, title, status, due date and how many people are done, plus the total. Filter by status, part of " +
        "the title or a contact, and page through long lists. Read-only; for who still owes what on one request, call " +
        "get_document_request with its id.",
      inputSchema: {
        status: z
          .enum(REQUEST_STATUSES)
          .optional()
          .describe("open = sent and still collecting; draft = saved, not sent yet; default any"),
        query: z.string().optional().describe("Part of the request title, e.g. \"year-end\""),
        contact_id: z.string().optional().describe("Only requests sent to this contact (its id from find_contact)"),
        limit: z.number().int().min(1).max(100).optional().describe("Requests per page, 1-100 (default 25)"),
        page: z.number().int().min(1).optional().describe("Page of results, from 1 (default 1); total says how many there are"),
      },
      outputSchema: { requests: z.array(z.record(z.string(), z.unknown())), total: z.number().int().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        const page = await client.listDocumentRequests(
          {
            status: args.status === "any" ? undefined : args.status,
            q: args.query,
            contactId: args.contact_id,
            limit: args.limit,
            page: args.page,
          },
          extra.signal,
        );
        const lines = page.items.map(requestLine);
        return {
          content: [{ type: "text", text: lines.length ? lines.join("\n") : "No document requests match." }],
          structuredContent: { requests: page.items as unknown as Record<string, unknown>[], total: page.total },
        };
      }),
  );

  server.registerTool(
    "get_document_request",
    {
      title: "Get document request",
      description: "Show one document request: each person, their status, and which items are still missing, waiting for review or overdue.",
      inputSchema: { request_id: z.string().min(1).describe("The request's id, from list_document_requests, create_document_request or send_document_request") },
      outputSchema: requestDetailShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        const detail = await client.getDocumentRequest(args.request_id, extra.signal);
        return { content: [{ type: "text", text: describeRequestDetail(detail) }], structuredContent: fitToShape(requestDetailShape, detail) };
      }),
  );

  server.registerTool(
    "create_document_request",
    {
      title: "Create document request",
      description:
        "Save a document request as a draft: it asks people for documents through a private upload link, but emails no one. " +
        `The user reviews and sends drafts in ${DRAFTS_PLACE}. To email the recipients now, use send_document_request instead. ` +
        "Use a template, or list the documents to ask for.",
      inputSchema: {
        ...newRequestInputShape,
        // Up to 0.3.2, send: true emailed everyone from this tool. It's still
        // accepted so that call gets a clear answer rather than a quiet draft.
        send: z
          .boolean()
          .optional()
          .describe("Not used: this tool only saves drafts. To email the recipients, call send_document_request instead"),
      },
      outputSchema: createRequestOutputShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ send, ...args }, extra) =>
      guarded(async () => {
        // Sending from here would skip the confirmation apps give the
        // destructive send_document_request, so nothing is created.
        if (send) {
          throw new RequestInputError(
            "create_document_request only saves drafts, so nothing was created or sent. To email the recipients, call " +
              "send_document_request with the same details once the user has confirmed the recipients and wording; " +
              "to save a draft, leave send out.",
          );
        }
        return createDocumentRequest(client, args, false, extra.signal);
      }),
  );

  server.registerTool(
    "send_document_request",
    {
      title: "Send document request",
      description:
        "Email a new document request now: each recipient gets their own private upload link, in the user's name. " +
        "Call it only after the user has confirmed the recipients, the documents asked for and the wording; it can't be unsent. " +
        `A draft saved earlier with create_document_request is sent by the user in ${DRAFTS_PLACE}: calling this for it ` +
        "would make a second request. Use a template, or list the documents to ask for.",
      inputSchema: newRequestInputShape,
      outputSchema: createRequestOutputShape,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        try {
          return await createDocumentRequest(client, args, true, extra.signal);
        } catch (error) {
          throw withKeptDraft(error);
        }
      }),
  );

  server.registerTool(
    "send_document_request_reminder",
    {
      title: "Send document request reminder",
      description:
        "Email a reminder to one person on a document request (by email) or to everyone who still owes something. " +
        "Each person gets at most one manual reminder a day.",
      inputSchema: {
        request_id: z.string().min(1).describe("The request's id, from list_document_requests"),
        recipient_email: z.string().optional().describe("Remind only this person; omit to remind everyone still open"),
      },
      outputSchema: { reminded: z.number().int(), notReminded: z.array(z.string()) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        let recipientId: string | undefined;
        const email = args.recipient_email?.trim().toLowerCase();
        if (email) {
          const detail = await client.getDocumentRequest(args.request_id, extra.signal);
          const recipient = detail.recipients.find((r) => (r.email ?? "").toLowerCase() === email);
          if (!recipient) {
            const who = detail.recipients.map((r) => r.email).filter(Boolean).join(", ");
            throw new RequestInputError(`No one with the email ${email} is on this request.${who ? ` Recipients: ${who}.` : ""}`);
          }
          recipientId = recipient.id;
        }
        const result = await client.remindDocumentRequest(args.request_id, recipientId, extra.signal);
        const reminded = result.recipient ? 1 : result.reminded ?? 0;
        const notReminded = (result.results ?? []).filter((r) => !r.reminded).map((r) => r.message ?? "not reminded");
        const reasons = notReminded.map((reason) => (/[.!?]$/.test(reason) ? reason : `${reason}.`));
        const text = `Reminded ${reminded} ${reminded === 1 ? "person" : "people"}.${reasons.length ? ` Not reminded: ${reasons.join(" ")}` : ""}`;
        return { content: [{ type: "text", text }], structuredContent: { reminded, notReminded } };
      }),
  );

  server.registerTool(
    "list_request_templates",
    {
      title: "List request templates",
      description: "List saved document request templates: what each asks for, its default message and due date.",
      inputSchema: {},
      outputSchema: { templates: z.array(z.record(z.string(), z.unknown())) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_args, extra) =>
      guarded(async () => {
        const { items } = await client.listRequestTemplates(extra.signal);
        const lines = items.map((t) => `${t.id} · ${t.name}: ${(t.items ?? []).map((item) => item.label).join(", ") || "no items"}`);
        return {
          content: [{ type: "text", text: lines.length ? lines.join("\n") : "No templates yet." }],
          structuredContent: { templates: items as unknown as Record<string, unknown>[] },
        };
      }),
  );

  server.registerTool(
    "find_contact",
    {
      title: "Find contact",
      description:
        "Search the workspace's saved contacts by part of a name, email, organization, client reference or tag, and " +
        "return each match's id, name, email, organization and reference. Read-only. Use it to find who to ask before " +
        "create_document_request or send_document_request (pass the id as contact_id), or to filter list_document_requests by person.",
      inputSchema: {
        query: z.string().min(1).describe("Part of a name, email, organization, reference or tag, e.g. \"ruiz\" or \"acme.com\""),
        limit: z.number().int().min(1).max(50).optional().describe("Most matches to return, 1-50 (default 10)"),
      },
      outputSchema: { contacts: z.array(z.record(z.string(), z.unknown())) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        const { items } = await client.findContacts(args.query.trim(), args.limit ?? 10, extra.signal);
        const lines = items.map((c) =>
          [c.id, c.displayName, c.email, c.organizationName, c.reference].filter(Boolean).join(" · "),
        );
        return {
          content: [{ type: "text", text: lines.length ? lines.join("\n") : `No contacts match "${args.query.trim()}".` }],
          structuredContent: { contacts: items as unknown as Record<string, unknown>[] },
        };
      }),
  );
}
