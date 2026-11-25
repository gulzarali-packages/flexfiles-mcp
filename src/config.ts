import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// package.json sits one level above both src/ and dist/.
export const VERSION: string = (require("../package.json") as { version: string }).version;

export const DEFAULT_API_URL = "https://api.flexfiles.io/api/v1";

// Sent on every API request so FlexFiles can count usage per integration
// (stored with each conversion; never used for access decisions).
export const CLIENT_NAME = "mcp-local";

export interface ServerConfig {
  apiKey?: string;
  apiUrl: string;
  clientTag: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const apiKey = env.FLEXFILES_API_KEY?.trim() || undefined;
  const apiUrl = (env.FLEXFILES_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
  const parsed = new URL(apiUrl);
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  // The key travels in a header; refuse to send it over plain http except to
  // a local development API.
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error(`FLEXFILES_API_URL must be an https:// URL (got ${parsed.protocol}//${parsed.host}).`);
  }
  return { apiKey, apiUrl, clientTag: `${CLIENT_NAME}/${VERSION}` };
}
