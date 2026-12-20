import type { FlexFilesClient } from "./api/client.js";
import type { DocumentRequest, DocumentRequestDetail, Folder, RequestTemplate } from "./api/types.js";

// Words for document request data, and finding a folder or template from
// what a person would say ("the Clients folder", "Year-end template").

const OBJECT_ID = /^[0-9a-f]{24}$/i;

export class RequestInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestInputError";
  }
}

const DONE_ITEM_STATUSES = new Set(["accepted", "waived"]);
const ITEM_STATUS_WORDS: Record<string, string> = {
  missing: "missing",
  submitted: "sent, waiting for your review",
  accepted: "accepted",
  rejected: "rejected, needs a new copy",
  declined: "declined",
  waived: "waived",
};

/** The day a date falls on in the request's time zone (YYYY-MM-DD), as its emails and upload page show it. */
export function day(iso?: string | null, timeZone?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

export function requestLine(request: DocumentRequest): string {
  const counts = request.counts ?? {};
  const people = counts.recipients ? ` · ${counts.completedRecipients ?? 0} of ${counts.recipients} done` : "";
  const due = request.dueAt ? ` · due ${day(request.dueAt, request.timezone)}` : "";
  return `${request.id} · ${request.title} · ${request.status}${people}${due}`;
}

/** Who has sent what: one line per person with what is still missing. */
export function describeRequestDetail(detail: DocumentRequestDetail): string {
  const { request, recipients, matrix } = detail;
  const lines = [`${request.title} (${request.id}) · ${request.status}${request.dueAt ? ` · due ${day(request.dueAt, request.timezone)}` : ""}`];
  if (!recipients.length) {
    lines.push(request.status === "draft" ? "Draft: not sent to anyone yet." : "No recipients.");
  }
  for (const recipient of recipients) {
    const states = matrix[recipient.id] ?? {};
    const who = recipient.email ? `${recipient.name || recipient.email} <${recipient.email}>` : recipient.name;
    const required = recipient.progress?.required;
    const satisfied = recipient.progress?.satisfied;
    const progress = required ? ` · ${satisfied ?? 0} of ${required} required items in` : "";
    lines.push(`- ${who} · ${recipient.status}${progress}`);
    const open = (request.items ?? [])
      .map((item) => ({ item, state: states[item.id] }))
      .filter(({ state }) => state && !DONE_ITEM_STATUSES.has(state.status));
    for (const { item, state } of open) {
      const overdue = state!.isOverdue ? " (overdue)" : "";
      lines.push(`  · ${item.label}: ${ITEM_STATUS_WORDS[state!.status] ?? state!.status}${overdue}`);
    }
  }
  return lines.join("\n");
}

/** "Clients/Acme", "clients / acme " and "Clients / Acme" all read the same. */
const normalPath = (value: string) =>
  value
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" / ")
    .toLowerCase();

/** A folder by id, path ("Clients / Acme") or name; never a guess between several. */
export async function resolveFolder(client: FlexFilesClient, folder: string, signal?: AbortSignal): Promise<Folder> {
  const wanted = folder.trim();
  // FlexFiles searches paths as "Clients / Acme"; ask for the last part so a
  // path typed without spaces still finds its folder.
  const search = OBJECT_ID.test(wanted) ? undefined : wanted.split("/").map((part) => part.trim()).filter(Boolean).pop() ?? wanted;
  const { items } = await client.listFolders(search, signal);
  const byId = items.find((f) => f.id === wanted);
  if (byId) return byId;
  const lower = normalPath(wanted);
  const exact = items.filter((f) => normalPath(f.path) === lower || f.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  const candidates = exact.length ? exact : items;
  if (!candidates.length) {
    throw new RequestInputError(`No folder you can add files to matches "${wanted}".`);
  }
  throw new RequestInputError(
    `Which folder? "${wanted}" matches ${candidates.length}: ${candidates.slice(0, 10).map((f) => `${f.path} (${f.id})`).join("; ")}. Pass its id.`,
  );
}

/** A template by id or name; never a guess between several. */
export async function resolveTemplate(client: FlexFilesClient, template: string, signal?: AbortSignal): Promise<RequestTemplate> {
  const wanted = template.trim();
  const { items } = await client.listRequestTemplates(signal);
  const byId = items.find((t) => t.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const exact = items.filter((t) => t.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  const partial = exact.length ? exact : items.filter((t) => t.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (!partial.length) {
    const names = items.map((t) => t.name).join(", ");
    throw new RequestInputError(`No template matches "${wanted}".${names ? ` Templates: ${names}.` : " There are no templates yet."}`);
  }
  throw new RequestInputError(`Which template? "${wanted}" matches ${partial.map((t) => `${t.name} (${t.id})`).join("; ")}.`);
}
