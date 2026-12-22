import { VERSION, type ServerConfig } from "../config.js";
import { sleep, withTimeout } from "../util.js";
import type {
  Account,
  ApiEnvelope,
  Contact,
  Conversion,
  ConversionResult,
  DocumentRequest,
  DocumentRequestDetail,
  Folder,
  Paged,
  ReminderResult,
  RequestTemplate,
  ToolInfo,
} from "./types.js";

export const ACCOUNT_KEYS_URL = "https://flexfiles.io/en/account#api-keys";
export const PRICING_URL = "https://flexfiles.io/en/pricing?utm_source=mcp&utm_medium=mcp-local";

const DEFAULT_TIMEOUT_MS = 30_000;
// Uploads can be large (up to 5 GB on Business), so creating a conversion
// gets a long ceiling; the caller's abort signal still stops it.
const UPLOAD_TIMEOUT_MS = 60 * 60_000;
// A 429 asking to wait longer than this is reported instead of slept on.
const MAX_RETRY_AFTER_SECONDS = 30;

// What each API key scope is called in FlexFiles (Account > API Keys > Edit access).
export const SCOPE_LABELS: Record<string, string> = {
  convert: "Conversions",
  "requests:read": "View document requests",
  "requests:write": "Send and manage document requests",
  "contacts:read": "View contacts",
  "contacts:write": "Add contacts",
};

export class FlexFilesApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterSeconds?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "FlexFilesApiError";
  }
}

type FetchLike = typeof fetch;

interface RequestOptions {
  body?: FormData;
  /** Sent as a JSON body. */
  json?: unknown;
  auth?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOn429?: boolean;
}

export interface ListConversionsParams {
  status?: string;
  action?: string;
  limit?: number;
  source?: string;
}

export interface ListDocumentRequestsParams {
  status?: string;
  q?: string;
  contactId?: string;
  folderId?: string;
  limit?: number;
  page?: number;
}

export interface CreateDocumentRequestBody {
  folderId: string;
  templateId?: string;
  title?: string;
  message?: string;
  items?: { type: "file"; label: string; required: boolean }[];
  recipients: ({ contactId: string } | { name?: string; email: string; saveAsContact?: boolean })[];
  dueAt?: string;
  /** IANA time zone: a bare due date ends at midnight there, and emails show dates in it. */
  timezone?: string;
  send: boolean;
  source: "mcp";
}

function queryString(params: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
  }
  return query.size ? `?${query}` : "";
}

/** Ends a message with a full stop so text added after it reads right. */
function sentence(text: string): string {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

export class FlexFilesClient {
  constructor(
    private readonly config: ServerConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  get hasApiKey(): boolean {
    return Boolean(this.config.apiKey);
  }

  get apiHost(): string {
    return new URL(this.config.apiUrl).host;
  }

  authCheck(signal?: AbortSignal): Promise<Account> {
    return this.request<Account>("GET", "/auth-check", { signal });
  }

  listTools(signal?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ToolInfo[]> {
    return this.request<ToolInfo[]>("GET", "/tools", { auth: false, signal, timeoutMs });
  }

  createConversion(body: FormData, signal?: AbortSignal): Promise<Conversion> {
    return this.request<Conversion>("POST", "/conversions", { body, signal, timeoutMs: UPLOAD_TIMEOUT_MS });
  }

  getConversion(conversionId: string, signal?: AbortSignal): Promise<Conversion> {
    return this.request<Conversion>("GET", `/conversions/${encodeURIComponent(conversionId)}`, { signal });
  }

  getResult(conversionId: string, signal?: AbortSignal): Promise<ConversionResult> {
    return this.request<ConversionResult>("GET", `/conversions/${encodeURIComponent(conversionId)}/result`, { signal });
  }

  listConversions(params: ListConversionsParams, signal?: AbortSignal): Promise<Conversion[]> {
    return this.request<Conversion[]>("GET", `/conversions${queryString(params)}`, { signal });
  }

  listDocumentRequests(params: ListDocumentRequestsParams, signal?: AbortSignal): Promise<Paged<DocumentRequest>> {
    return this.request<Paged<DocumentRequest>>("GET", `/document-requests${queryString(params)}`, { signal });
  }

  getDocumentRequest(requestId: string, signal?: AbortSignal): Promise<DocumentRequestDetail> {
    return this.request<DocumentRequestDetail>("GET", `/document-requests/${encodeURIComponent(requestId)}`, { signal });
  }

  createDocumentRequest(body: CreateDocumentRequestBody, signal?: AbortSignal): Promise<DocumentRequestDetail> {
    return this.request<DocumentRequestDetail>("POST", "/document-requests", { json: body, signal });
  }

  remindDocumentRequest(requestId: string, recipientId: string | undefined, signal?: AbortSignal): Promise<ReminderResult> {
    return this.request<ReminderResult>("POST", `/document-requests/${encodeURIComponent(requestId)}/remind`, {
      json: recipientId ? { recipientId } : {},
      signal,
    });
  }

  listRequestTemplates(signal?: AbortSignal): Promise<Paged<RequestTemplate>> {
    return this.request<Paged<RequestTemplate>>("GET", "/document-request-templates", { signal });
  }

  listFolders(q: string | undefined, signal?: AbortSignal): Promise<Paged<Folder>> {
    return this.request<Paged<Folder>>("GET", `/folders${queryString({ q })}`, { signal });
  }

  findContacts(q: string, limit: number, signal?: AbortSignal): Promise<Paged<Contact>> {
    return this.request<Paged<Contact>>("GET", `/contacts${queryString({ q, limit })}`, { signal });
  }

  private async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const { json, auth = true, signal, timeoutMs = DEFAULT_TIMEOUT_MS, retryOn429 = true } = options;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `flexfiles-mcp/${VERSION}`,
      "X-FlexFiles-Client": this.config.clientTag,
    };
    let body: FormData | string | undefined = options.body;
    if (json !== undefined) {
      body = JSON.stringify(json);
      headers["Content-Type"] = "application/json";
    }
    if (auth) {
      if (!this.config.apiKey) {
        throw new FlexFilesApiError(
          `No FlexFiles API key is set. Create one at ${ACCOUNT_KEYS_URL} (Pro and Business plans) ` +
            "and put it in FLEXFILES_API_KEY in this MCP server's configuration.",
          401,
        );
      }
      headers["X-Api-Key"] = this.config.apiKey;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.apiUrl}${path}`, {
        method,
        headers,
        body,
        // A request carrying the key never follows a redirect: fetch would
        // keep the X-Api-Key header on a cross-origin hop.
        redirect: "manual",
        signal: withTimeout(timeoutMs, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
      throw new FlexFilesApiError(`Could not reach FlexFiles at ${this.apiHost}: ${reason}`, 0);
    }

    const envelope = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
    if (response.ok && envelope && envelope.status !== false) {
      return envelope.data;
    }

    // Retry-After only means "rate limited" on the limiter's own answers: the
    // API's other 429s (e.g. a reminder already sent today) carry the
    // limiter's window header too, and "try again in 54 seconds" was wrong.
    const isRateLimit = response.status === 429 && (!envelope?.message || /^too many requests/i.test(String(envelope.message)));
    const retryAfter = isRateLimit ? retryAfterSeconds(response.headers.get("Retry-After")) : undefined;
    if (response.status === 429 && retryOn429 && retryAfter !== undefined && retryAfter <= MAX_RETRY_AFTER_SECONDS && !body) {
      await sleep(retryAfter * 1000, signal);
      return this.request<T>(method, path, { ...options, retryOn429: false });
    }
    throw this.errorFor(response, envelope, retryAfter);
  }

  private errorFor(response: Response, envelope: ApiEnvelope<unknown> | null, retryAfter?: number): FlexFilesApiError {
    const status = response.status;
    const apiMessage = typeof envelope?.message === "string" && envelope.message.trim() ? envelope.message.trim() : "";
    if (status >= 300 && status < 400) {
      return new FlexFilesApiError(`FlexFiles answered with an unexpected redirect (${status}).`, status);
    }
    if (status === 401) {
      return new FlexFilesApiError(
        `${apiMessage || "The API key was not accepted."} Check FLEXFILES_API_KEY; keys are managed at ${ACCOUNT_KEYS_URL}.`,
        status,
      );
    }
    const scope = status === 403 ? /does not have the '([^']+)' scope/.exec(apiMessage)?.[1] : undefined;
    if (scope) {
      const label = SCOPE_LABELS[scope] ?? scope;
      return new FlexFilesApiError(
        `This API key doesn't have "${label}" access. Turn it on with Edit access next to the key at ${ACCOUNT_KEYS_URL}.`,
        status,
      );
    }
    if (status === 403 && /plan|api access/i.test(apiMessage)) {
      // Say which plan has it, not just "upgrade".
      const which = /document request/i.test(apiMessage) ? " Document requests come with the Business plan." : "";
      return new FlexFilesApiError(`${apiMessage}${which} Compare plans: ${PRICING_URL}`, status, undefined, envelope?.data);
    }
    if (status === 429) {
      const wait = retryAfter !== undefined ? ` Try again in ${retryAfter} seconds.` : "";
      return new FlexFilesApiError(`${sentence(apiMessage || "FlexFiles rate limit reached.")}${wait}`, status, retryAfter, envelope?.data);
    }
    if (status >= 500) {
      const base = apiMessage || "FlexFiles had a server error.";
      const retry = /try again/i.test(base) ? "" : " Try again shortly.";
      return new FlexFilesApiError(`${base}${retry} (HTTP ${status})`, status, undefined, envelope?.data);
    }
    if (status === 404 && !apiMessage) {
      // Usually FLEXFILES_API_URL pointing at the website or missing /api/v1.
      return new FlexFilesApiError(
        `FlexFiles answered HTTP 404 at ${this.apiHost}. Check FLEXFILES_API_URL: it should end in /api/v1 ` +
          "(https://api.flexfiles.io/api/v1), or leave it unset.",
        status,
      );
    }
    return new FlexFilesApiError(apiMessage || `FlexFiles answered HTTP ${status}.`, status, retryAfter, envelope?.data);
  }
}
