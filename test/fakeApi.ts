import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { FALLBACK_TOOLS } from "../src/catalogFallback.js";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  form?: Record<string, { value: string } | { fileName: string; size: number; bytes: Buffer }>[];
  json?: Record<string, unknown>;
}

const SAMPLE_DETAIL = {
  request: {
    id: "r1",
    title: "Year-end 2026",
    status: "sent",
    dueAt: "2027-01-31T17:00:00Z",
    items: [
      { id: "item_bank", type: "file", label: "Bank statements", required: true },
      { id: "item_payroll", type: "file", label: "Payroll summary", required: true },
      { id: "item_id", type: "file", label: "Photo ID", required: true },
    ],
    counts: { recipients: 2, completedRecipients: 1 },
  },
  recipients: [
    { id: "p1", name: "Sam Lee", email: "sam@example.com", status: "in_progress", progress: { required: 3, satisfied: 1 } },
    { id: "p2", name: "Ana Ruiz", email: "ana@example.com", status: "completed", progress: { required: 3, satisfied: 3 } },
  ],
  matrix: {
    p1: {
      item_bank: { status: "accepted" },
      item_payroll: { status: "missing", isOverdue: true },
      item_id: { status: "submitted" },
    },
    p2: { item_bank: { status: "accepted" }, item_payroll: { status: "waived" }, item_id: { status: "accepted" } },
  },
};

interface FakeConversion {
  id: string;
  action: string;
  // Statuses the next GETs return, in order; the last one repeats.
  statuses: string[];
  polls: number;
  outputCount: number;
  error?: string;
}

/** A small stand-in for the FlexFiles public API, enough to drive the MCP server end to end. */
export class FakeApi {
  readonly requests: RecordedRequest[] = [];
  readonly conversions = new Map<string, FakeConversion>();
  apiKey = "ff_test_key";
  toolsAvailable = true;
  nextStatuses: string[] = ["queued", "completed"];
  nextOutputCount = 1;
  nextError?: string;
  createStatus = 202;
  createMessage?: string;
  resultBytes = Buffer.from("%PDF-1.7\nconverted\n");
  resultFileName = "report_compressed.pdf";
  downloadStatus = 200;
  // The input name the API reports for a conversion.
  inputName = "report.pdf";
  // Document requests: a 403 "does not have the '<scope>' scope" when set.
  missingScope?: string;
  // When set, a request created with send: true fails like the API's send
  // checks (plan limits), which keep the request as a draft and name it.
  sendRefusal?: { status: number; message: string };
  folders = [
    { id: "64b000000000000000000001", name: "Clients", path: "Clients" },
    { id: "64b000000000000000000002", name: "Acme", path: "Clients / Acme" },
    { id: "64b000000000000000000003", name: "Acme", path: "Archive / Acme" },
  ];
  templates = [
    { id: "t1", name: "Year-end accounts", items: [{ id: "a", type: "file", label: "Bank statements" }] },
    { id: "t2", name: "Year-end payroll", items: [] },
  ];
  contacts = [
    { id: "c1", displayName: "Sam Lee", email: "sam@example.com", organizationName: "Lee Bakery", reference: "CL-1" },
  ];
  remindAnswer: unknown = { reminded: 1, results: [{ recipientId: "p1", reminded: true }] };
  private server?: Server;
  private counter = 0;

  get url(): string {
    const address = this.server!.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  get apiUrl(): string {
    return `${this.url}/api/v1`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: false, statusCode: 500, message: String(error), data: null }));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private ok(res: ServerResponse, data: unknown, status = 200): void {
    this.send(res, status, { status: true, statusCode: status, message: null, data, errors: null });
  }

  private fail(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}, data: unknown = null): void {
    this.send(res, status, { status: false, statusCode: status, message, data, errors: null }, headers);
  }

  private async handleRequests(req: IncomingMessage, res: ServerResponse, url: URL, record: RecordedRequest): Promise<void> {
    if (this.missingScope) return this.fail(res, 403, `This API key does not have the '${this.missingScope}' scope.`);
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      record.json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    }
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    if (url.pathname === "/api/v1/folders") {
      return this.ok(res, { items: this.folders.filter((f) => !q || f.path.toLowerCase().includes(q)) });
    }
    if (url.pathname === "/api/v1/document-request-templates") return this.ok(res, { items: this.templates });
    if (url.pathname === "/api/v1/contacts") {
      return this.ok(res, { items: this.contacts.filter((c) => !q || `${c.displayName} ${c.email}`.toLowerCase().includes(q)) });
    }
    if (url.pathname === "/api/v1/document-requests" && req.method === "GET") {
      return this.ok(res, { items: [SAMPLE_DETAIL.request], total: 1, page: 1, limit: 25 });
    }
    if (url.pathname === "/api/v1/document-requests" && req.method === "POST") {
      const body = record.json as { title?: string; send?: boolean; recipients?: { name?: string; email?: string }[] };
      if (body.send && this.sendRefusal) return this.fail(res, this.sendRefusal.status, this.sendRefusal.message, {}, { draftId: "r8" });
      const recipients = body.send ? (body.recipients ?? []).map((r, i) => ({ id: `n${i}`, name: r.name ?? r.email, email: r.email, status: "pending", progress: { required: 1, satisfied: 0 } })) : [];
      const request = { ...SAMPLE_DETAIL.request, id: "r9", title: body.title ?? "Year-end accounts", status: body.send ? "sent" : "draft" };
      // addedLater: the real API may grow fields the server doesn't declare.
      return this.ok(res, { request, recipients, matrix: {}, addedLater: true }, 201);
    }
    const remind = url.pathname.match(/^\/api\/v1\/document-requests\/([^/]+)\/remind$/);
    if (remind && req.method === "POST") return this.ok(res, this.remindAnswer);
    const one = url.pathname.match(/^\/api\/v1\/document-requests\/([^/]+)$/);
    if (one) return one[1] === "r1" ? this.ok(res, { ...SAMPLE_DETAIL, addedLater: true }) : this.fail(res, 404, "Request not found");
    return this.fail(res, 404, "Not found");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const record: RecordedRequest = { method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers };
    this.requests.push(record);

    if (url.pathname.startsWith("/download/")) {
      res.writeHead(this.downloadStatus, { "Content-Type": "application/octet-stream" });
      res.end(this.downloadStatus === 200 ? this.resultBytes : "");
      return;
    }
    if (url.pathname === "/api/v1/tools") {
      if (!this.toolsAvailable) return this.fail(res, 404, "Not found");
      return this.ok(res, FALLBACK_TOOLS);
    }
    if (req.headers["x-api-key"] !== this.apiKey) {
      return this.fail(res, 401, "Invalid or revoked API key.");
    }
    if (url.pathname === "/api/v1/auth-check") {
      return this.ok(res, { userId: "u1", email: "dev@example.com", name: "Dev", plan: "Pro", workspace: "personal", apiKeyName: "MCP", scopes: ["convert"], addedLater: true });
    }
    if (/^\/api\/v1\/(document-request|folders|contacts)/.test(url.pathname)) {
      return this.handleRequests(req, res, url, record);
    }
    if (url.pathname === "/api/v1/conversions" && req.method === "POST") {
      const request = new Request(url, {
        method: "POST",
        headers: req.headers as Record<string, string>,
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
      } as RequestInit);
      const form = await request.formData();
      record.form = [];
      for (const [key, value] of form.entries()) {
        if (typeof value === "string") record.form.push({ [key]: { value } });
        else record.form.push({ [key]: { fileName: value.name, size: value.size, bytes: Buffer.from(await value.arrayBuffer()) } });
      }
      if (this.createStatus >= 400) return this.fail(res, this.createStatus, this.createMessage ?? "Rejected");
      this.counter += 1;
      const id = `conv${this.counter}`;
      const action = String(form.get("action"));
      this.conversions.set(id, { id, action, statuses: [...this.nextStatuses], polls: 0, outputCount: this.nextOutputCount, error: this.nextError });
      return this.ok(res, { conversionId: id, status: "queued", queuePosition: 1, estimatedSeconds: 5 }, 202);
    }
    if (url.pathname === "/api/v1/conversions" && req.method === "GET") {
      return this.ok(res, [...this.conversions.values()].map((c) => ({ conversionId: c.id, action: c.action, status: c.statuses.at(-1) })));
    }
    const match = url.pathname.match(/^\/api\/v1\/conversions\/([^/]+)(\/result)?$/);
    const conversion = match ? this.conversions.get(match[1]!) : undefined;
    if (!conversion) return this.fail(res, 404, "Conversion not found.");
    const status = conversion.statuses[Math.min(conversion.polls, conversion.statuses.length - 1)]!;
    if (match![2]) {
      if (status !== "completed") return this.fail(res, 409, `Conversion is not yet complete (status: ${status}).`);
      return this.ok(res, {
        conversionId: conversion.id,
        status: "completed",
        outputCount: conversion.outputCount,
        resultUrl: `${this.url}/download/${conversion.id}.pdf`,
        resultFileName: this.resultFileName,
        zipUrl: `${this.url}/download/${conversion.id}.zip`,
        zipFileName: "FlexFiles_compress.zip",
        expiresInSeconds: 3600,
      });
    }
    conversion.polls += 1;
    const view: Record<string, unknown> = { conversionId: conversion.id, action: conversion.action, status, files: [{ name: this.inputName }], addedLater: true };
    if (status === "completed") view.outputCount = conversion.outputCount;
    if (status === "failed") view.error = conversion.error ?? "Conversion failed.";
    return this.ok(res, view);
  }
}

export const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
export const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
