import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { FALLBACK_TOOLS } from "../src/catalogFallback.js";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  form?: Record<string, { value: string } | { fileName: string; size: number; bytes: Buffer }>[];
}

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

  private fail(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
    this.send(res, status, { status: false, statusCode: status, message, data: null, errors: null }, headers);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const record: RecordedRequest = { method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers };
    this.requests.push(record);

    if (url.pathname.startsWith("/download/")) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(this.resultBytes);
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
      return this.ok(res, { userId: "u1", email: "dev@example.com", name: "Dev", plan: "Pro", workspace: "personal", apiKeyName: "MCP", scopes: ["convert"] });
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
    const view: Record<string, unknown> = { conversionId: conversion.id, action: conversion.action, status, files: [{ name: "report.pdf" }] };
    if (status === "completed") view.outputCount = conversion.outputCount;
    if (status === "failed") view.error = conversion.error ?? "Conversion failed.";
    return this.ok(res, view);
  }
}

export const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
export const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
