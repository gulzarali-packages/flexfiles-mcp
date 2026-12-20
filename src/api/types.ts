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

// Document requests (API keys with requests:* and contacts:* access).

export interface RequestItem {
  id: string;
  type: string;
  label: string;
  required?: boolean;
  description?: string | null;
}

export interface DocumentRequest {
  id: string;
  title: string;
  message?: string | null;
  status: "draft" | "sent" | "completed" | "cancelled" | "expired" | string;
  folderId?: string | null;
  templateId?: string | null;
  items: RequestItem[];
  dueAt?: string | null;
  /** IANA time zone the request's dates are shown in. */
  timezone?: string | null;
  counts?: { recipients?: number; completedRecipients?: number; openItems?: number; overdueItems?: number; awaitingReview?: number };
  sentAt?: string | null;
  completedAt?: string | null;
  cancelledAt?: string | null;
  lastActivityAt?: string | null;
  createdAt?: string | null;
}

export interface RequestRecipient {
  id: string;
  name: string;
  email?: string | null;
  contactId?: string | null;
  status: string;
  progress?: { required?: number; satisfied?: number };
  nextDueAt?: string | null;
  completedAt?: string | null;
}

export interface ItemProgress {
  status: "missing" | "submitted" | "accepted" | "rejected" | "declined" | "waived" | string;
  isOverdue?: boolean;
  dueAt?: string | null;
  documentCount?: number;
}

export interface DocumentRequestDetail {
  request: DocumentRequest;
  recipients: RequestRecipient[];
  /** recipient id -> item id -> progress */
  matrix: Record<string, Record<string, ItemProgress>>;
}

export interface Paged<T> {
  items: T[];
  total?: number;
  page?: number;
  limit?: number;
}

export interface RequestTemplate {
  id: string;
  name: string;
  description?: string | null;
  items: RequestItem[];
  defaults?: { title?: string; message?: string; dueInDays?: number | null };
}

export interface Folder {
  id: string;
  name: string;
  path: string;
}

export interface Contact {
  id: string;
  displayName: string;
  firstName?: string | null;
  lastName?: string | null;
  organizationName?: string | null;
  email?: string | null;
  phone?: string | null;
  reference?: string | null;
  tags?: string[];
  status?: string;
}

export interface ReminderResult {
  status?: string;
  recipient?: RequestRecipient;
  reminded?: number;
  results?: { recipientId: string; reminded: boolean; message?: string }[];
}
