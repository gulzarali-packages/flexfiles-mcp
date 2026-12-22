import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FlexFilesClient } from "../src/api/client.js";
import { loadCatalog } from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { FakeApi } from "./fakeApi.js";

describe("document request tools", () => {
  const api = new FakeApi();
  let client: Client;

  beforeAll(async () => {
    await api.start();
  });
  afterAll(async () => {
    await api.stop();
  });

  beforeEach(async () => {
    api.requests.length = 0;
    api.missingScope = undefined;
    api.sendRefusal = undefined;
    api.remindAnswer = { reminded: 1, results: [{ recipientId: "p1", reminded: true }] };
    const config = loadConfig({ FLEXFILES_API_URL: api.apiUrl, FLEXFILES_API_KEY: api.apiKey });
    const apiClient = new FlexFilesClient(config);
    const server = createServer({ client: apiClient, catalog: await loadCatalog(apiClient) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    // As real apps do; from here the SDK checks results against output schemas.
    await client.listTools();
  });
  afterEach(async () => {
    await client.close();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result: CallToolResult) => result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
  const sent = (method: string, prefix: string) => api.requests.filter((r) => r.method === method && r.path.startsWith(prefix));

  it("marks reads as read-only, and sending a request as destructive so apps ask first", async () => {
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ["list_document_requests", "get_document_request", "list_request_templates", "find_contact"]) {
      expect(hints[name]).toMatchObject({ readOnlyHint: true });
    }
    for (const name of ["create_document_request", "send_document_request_reminder"]) {
      expect(hints[name]).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    }
    expect(hints.send_document_request).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(client.getInstructions()).toContain("create_document_request only saves a draft and emails no one");
    expect(client.getInstructions()).toContain("confirm the recipients and wording with the user before calling them");
  });

  it("lists requests with who is done, and says what each person still owes", async () => {
    const list = await call("list_document_requests", { status: "open", query: "year" });
    expect(sent("GET", "/api/v1/document-requests")[0]!.path).toBe("/api/v1/document-requests?status=open&q=year");
    expect(text(list)).toBe("r1 · Year-end 2026 · sent · 1 of 2 done · due 2027-01-31");

    const detail = await call("get_document_request", { request_id: "r1" });
    expect(text(detail)).toBe(
      [
        "Year-end 2026 (r1) · sent · due 2027-01-31",
        "- Sam Lee <sam@example.com> · in_progress · 1 of 3 required items in",
        "  · Payroll summary: missing (overdue)",
        "  · Photo ID: sent, waiting for your review",
        "- Ana Ruiz <ana@example.com> · completed · 3 of 3 required items in",
      ].join("\n"),
    );
    expect(detail.structuredContent).toMatchObject({ request: { id: "r1" } });
    expect((await call("get_document_request", { request_id: "nope" })).isError).toBe(true);
  });

  it("sends a request from a template and a folder path only through send_document_request, tagged as MCP", async () => {
    const result = await call("send_document_request", {
      folder: "clients / acme",
      template: "year-end accounts",
      recipients: [{ name: "Sam Lee", email: "sam@example.com" }, { contact_id: "c1" }],
      due_at: "2027-01-31",
    });
    expect(result.isError).toBeFalsy();
    expect(sent("POST", "/api/v1/document-requests")[0]!.json).toEqual({
      folderId: "64b000000000000000000002",
      templateId: "t1",
      recipients: [{ name: "Sam Lee", email: "sam@example.com", saveAsContact: false }, { contactId: "c1" }],
      dueAt: "2027-01-31",
      // The bare date ends at midnight where the user is.
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      send: true,
      source: "mcp",
    });
    expect(text(result)).toMatch(/^Sent "Year-end accounts" to 2 people; files go to Clients \/ Acme\./);
    expect(result.structuredContent).toMatchObject({ folderPath: "Clients / Acme", summary: expect.stringMatching(/^Sent "Year-end accounts"/) });
    const { tools } = await client.listTools();
    const sendTool = tools.find((tool) => tool.name === "send_document_request")!;
    expect(sendTool.description).toMatch(/only after the user has confirmed the recipients/);
    expect(sendTool.inputSchema.properties).not.toHaveProperty("send");
  });

  it("refuses send: true on create_document_request, creating nothing, and points to send_document_request", async () => {
    const result = await call("create_document_request", {
      folder: "clients / acme",
      template: "year-end accounts",
      recipients: [{ email: "sam@example.com" }],
      send: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^create_document_request only saves drafts, so nothing was created or sent\. To email the recipients, call send_document_request/);
    expect(sent("POST", "/api/v1/document-requests")).toHaveLength(0);
  });

  it("says a request that couldn't be sent was kept as a draft, so it isn't made twice", async () => {
    api.sendRefusal = { status: 403, message: "At most 5 recipients per request on your plan" };
    const result = await call("send_document_request", { folder: "Clients", items: ["ID"], title: "T", recipients: [{ email: "sam@example.com" }] });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(
      /^At most 5 recipients per request on your plan Compare plans: \S+\nIt wasn't sent: FlexFiles kept it as a draft \(r8\) that the user can fix and send in FlexFiles \(Workspace > Requests\)\.$/,
    );
    api.sendRefusal = { status: 422, message: "Due dates must be in the future" };
    const pastDue = await call("send_document_request", { folder: "Clients", items: ["ID"], title: "T", recipients: [{ email: "sam@example.com" }], due_at: "2020-01-01" });
    expect(text(pastDue)).toBe(
      "Due dates must be in the future\nIt wasn't sent: FlexFiles kept it as a draft (r8) that the user can fix and send in FlexFiles (Workspace > Requests).",
    );
    // Other failures carry no draft and read as the API said.
    api.missingScope = "requests:write";
    const noScope = await call("send_document_request", { folder: "Clients", items: ["ID"], title: "T", recipients: [{ email: "sam@example.com" }] });
    expect(text(noScope)).not.toContain("kept it as a draft");
  });

  it("saves a draft, emailing no one", async () => {
    const result = await call("create_document_request", {
      folder: "clients / acme",
      template: "year-end accounts",
      recipients: [{ email: "sam@example.com" }],
    });
    expect(result.isError).toBeFalsy();
    expect(sent("POST", "/api/v1/document-requests")[0]!.json).toMatchObject({ send: false });
    expect(text(result)).toMatch(/as a draft \(not sent\); files will go to Clients \/ Acme\. The user can review and send it in FlexFiles/);
    // Apps that show the model structuredContent instead of the text (Claude
    // Desktop, Claude Code) still learn the folder and that nothing was sent.
    expect(result.structuredContent).toMatchObject({
      request: { status: "draft" },
      folderPath: "Clients / Acme",
      summary: expect.stringMatching(/as a draft \(not sent\); files will go to Clients \/ Acme\. The user can review and send it in FlexFiles/),
    });
    const { tools } = await client.listTools();
    const create = tools.find((tool) => tool.name === "create_document_request")!;
    expect(create.description).toMatch(/^Save a document request as a draft: .* but emails no one\./);
    expect(create.description).toContain("use send_document_request instead");
  });

  it("finds a folder from a path typed without spaces", async () => {
    const result = await call("create_document_request", { folder: "Clients/Acme", items: ["ID"], recipients: [{ email: "sam@example.com" }], title: "T", send: false });
    expect(result.isError).toBeFalsy();
    expect(sent("POST", "/api/v1/document-requests")[0]!.json).toMatchObject({ folderId: "64b000000000000000000002" });
  });

  it("saves a draft from listed documents when asked not to send", async () => {
    const result = await call("create_document_request", {
      folder: "64b000000000000000000001",
      items: ["Bank statements", " "],
      title: "Q4",
      recipients: [{ email: "sam@example.com" }],
      send: false,
      save_as_contacts: true,
    });
    const body = sent("POST", "/api/v1/document-requests")[0]!.json!;
    expect(body.items).toEqual([{ type: "file", label: "Bank statements", required: true }]);
    expect(body).toMatchObject({ title: "Q4", send: false, recipients: [{ email: "sam@example.com", saveAsContact: true }] });
    expect(text(result)).toMatch(/^Saved "Q4" as a draft \(not sent\); files will go to Clients\./);
  });

  it("asks instead of guessing, and checks input before anything is sent", async () => {
    const ambiguous = await call("create_document_request", { folder: "Acme", items: ["ID"], recipients: [{ email: "sam@example.com" }] });
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain('Which folder? "Acme" matches 2: Clients / Acme (64b000000000000000000002); Archive / Acme (64b000000000000000000003)');
    const template = await call("create_document_request", { folder: "Clients", template: "year-end", recipients: [{ email: "sam@example.com" }] });
    expect(text(template)).toContain('Which template? "year-end" matches Year-end accounts (t1); Year-end payroll (t2).');
    const nothing = await call("create_document_request", { folder: "Clients", recipients: [{ email: "sam@example.com" }] });
    expect(text(nothing)).toBe("Give a template, or the items (documents) to ask for.");
    const noEmail = await call("create_document_request", { folder: "Clients", items: ["ID"], recipients: [{ name: "Sam" }] });
    expect(text(noEmail)).toBe("Recipient 1 needs an email or a contact_id.");
    const sendNoEmail = await call("send_document_request", { folder: "Clients", items: ["ID"], recipients: [{ name: "Sam" }] });
    expect(text(sendNoEmail)).toBe("Recipient 1 needs an email or a contact_id.");
    const sendAmbiguous = await call("send_document_request", { folder: "Acme", items: ["ID"], recipients: [{ email: "sam@example.com" }] });
    expect(text(sendAmbiguous)).toContain('Which folder? "Acme" matches 2');
    expect(sent("POST", "/api/v1/document-requests")).toHaveLength(0);
  });

  it("reminds one person found by email, or everyone still open", async () => {
    api.remindAnswer = { status: "sent", recipient: { id: "p1", name: "Sam Lee", email: "sam@example.com", status: "in_progress" } };
    const one = await call("send_document_request_reminder", { request_id: "r1", recipient_email: "SAM@example.com" });
    expect(sent("POST", "/api/v1/document-requests/r1/remind")[0]!.json).toEqual({ recipientId: "p1" });
    expect(text(one)).toBe("Reminded 1 person.");

    api.remindAnswer = { reminded: 1, results: [{ recipientId: "p1", reminded: true }, { recipientId: "p3", reminded: false, message: "You already sent a reminder in the last 24 hours" }] };
    const all = await call("send_document_request_reminder", { request_id: "r1" });
    expect(sent("POST", "/api/v1/document-requests/r1/remind")[1]!.json).toEqual({});
    expect(text(all)).toBe("Reminded 1 person. Not reminded: You already sent a reminder in the last 24 hours.");

    const stranger = await call("send_document_request_reminder", { request_id: "r1", recipient_email: "bob@example.com" });
    expect(text(stranger)).toBe("No one with the email bob@example.com is on this request. Recipients: sam@example.com, ana@example.com.");
  });

  it("lists templates and finds contacts", async () => {
    expect(text(await call("list_request_templates"))).toBe("t1 · Year-end accounts: Bank statements\nt2 · Year-end payroll: no items");
    expect(text(await call("find_contact", { query: "sam" }))).toBe("c1 · Sam Lee · sam@example.com · Lee Bakery · CL-1");
    expect(sent("GET", "/api/v1/contacts")[0]!.path).toBe("/api/v1/contacts?q=sam&limit=10");
    expect(text(await call("find_contact", { query: "zoe" }))).toBe('No contacts match "zoe".');
  });

  it("says which access a key is missing", async () => {
    api.missingScope = "requests:write";
    const result = await call("send_document_request_reminder", { request_id: "r1" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      'This API key doesn\'t have "Send and manage document requests" access. Turn it on with Edit access next to the key at https://flexfiles.io/en/account#api-keys.',
    );
  });
});

describe("request dates", () => {
  it("shows a due date as the day it falls on in the request's time zone", async () => {
    const { day } = await import("../src/requests.js");
    expect(day("2027-02-01T04:59:59Z", "America/New_York")).toBe("2027-01-31");
    expect(day("2027-01-31T18:59:59Z", "Asia/Karachi")).toBe("2027-01-31");
    expect(day("2027-01-31T23:59:59Z")).toBe("2027-01-31");
    expect(day("2027-01-31T23:59:59Z", "Not/AZone")).toBe("2027-01-31");
    expect(day(null)).toBeNull();
  });
});

describe("result sizes", () => {
  it("says how much smaller or larger the result is", async () => {
    const { sizeChange } = await import("../src/server.js");
    expect(sizeChange(238_079, 200_514)).toBe("Size: 232 KB → 196 KB (16% smaller).");
    expect(sizeChange(1_845_988, 1_868_416)).toBe("Size: 1.8 MB → 1.8 MB (1% larger).");
    expect(sizeChange(1000, 1000)).toBe("Size: 1000 bytes → 1000 bytes (about the same size).");
  });
});
