// Shapes returned by the FlexFiles public API (/api/v1). Mirrors the
// backend's OpenAPI document at GET /api/v1/openapi.json.

export type FileKind = "pdf" | "image" | "word" | "html";

export interface ToolChoice {
  value: string;
  label: string;
}

export interface ToolSetting {
  key: string;
  label: string;
  type: "string" | "integer" | "boolean" | "password" | "json" | "file";
  required: boolean;
  help?: string;
  default?: string;
  choices?: ToolChoice[];
}

export interface ToolInfo {
  action: string;
  label: string;
  summary: string;
  accepts: FileKind[];
  minFiles: number;
  maxFiles: number;
  settings: ToolSetting[];
  extraFiles?: ToolSetting[];
  filesHelp?: string;
  settingsHelp?: string;
}

export interface ApiEnvelope<T> {
  status: boolean;
  statusCode: number;
  message?: string | null;
  data: T;
  errors?: unknown;
}

export interface Account {
  userId?: string;
  email?: string | null;
  name?: string | null;
  plan?: string | null;
  workspace?: "personal" | "team";
  apiKeyName?: string | null;
  scopes?: string[];
}

export type ConversionStatus = "pending" | "queued" | "processing" | "completed" | "failed";

export interface Conversion {
  conversionId: string;
  action?: string;
  status: ConversionStatus | string;
  files?: { name?: string | null }[];
  createdAt?: string | null;
  completedAt?: string | null;
  outputCount?: number | null;
  resultNotice?: Record<string, unknown>;
  error?: string;
  queuePosition?: number | null;
  estimatedSeconds?: number | null;
}

export interface ConversionResult {
  conversionId: string;
  status: "completed";
  outputCount?: number | null;
  resultUrl?: string;
  resultFileName?: string;
  zipUrl?: string;
  zipFileName?: string;
  expiresInSeconds?: number;
  resultNotice?: Record<string, unknown>;
}

export const TERMINAL_STATUSES = new Set(["completed", "failed"]);
