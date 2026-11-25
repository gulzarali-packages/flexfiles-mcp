import { VERSION, type ServerConfig } from "../config.js";
import { sleep, withTimeout } from "../util.js";
import type { Account, ApiEnvelope, Conversion, ConversionResult, ToolInfo } from "./types.js";

export const ACCOUNT_KEYS_URL = "https://flexfiles.io/en/account#api-keys";
export const PRICING_URL = "https://flexfiles.io/en/pricing?utm_source=mcp&utm_medium=mcp-local";

const DEFAULT_TIMEOUT_MS = 30_000;
// Uploads can be large (up to 5 GB on Business), so creating a conversion
// gets a long ceiling; the caller's abort signal still stops it.
const UPLOAD_TIMEOUT_MS = 60 * 60_000;
// A 429 asking to wait longer than this is reported instead of slept on.
const MAX_RETRY_AFTER_SECONDS = 30;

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
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const suffix = query.size ? `?${query}` : "";
    return this.request<Conversion[]>("GET", `/conversions${suffix}`, { signal });
  }

  private async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const { body, auth = true, signal, timeoutMs = DEFAULT_TIMEOUT_MS, retryOn429 = true } = options;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `flexfiles-mcp/${VERSION}`,
      "X-FlexFiles-Client": this.config.clientTag,
    };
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

    const retryAfter = retryAfterSeconds(response.headers.get("Retry-After"));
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
    if (status === 403 && /plan|api access/i.test(apiMessage)) {
      return new FlexFilesApiError(`${apiMessage} Plans with API access: ${PRICING_URL}`, status);
    }
    if (status === 429) {
      const wait = retryAfter !== undefined ? ` Try again in ${retryAfter} seconds.` : "";
      return new FlexFilesApiError(`${apiMessage || "FlexFiles rate limit reached."}${wait}`, status, retryAfter);
    }
    if (status >= 500) {
      return new FlexFilesApiError(
        `${apiMessage || "FlexFiles had a server error."} (HTTP ${status}). Try again shortly.`,
        status,
        undefined,
        envelope?.data,
      );
    }
    return new FlexFilesApiError(apiMessage || `FlexFiles answered HTTP ${status}.`, status, retryAfter, envelope?.data);
  }
}
