import { describe, expect, it } from "vitest";

import { FlexFilesApiError, FlexFilesClient, PRICING_URL } from "../src/api/client.js";
import { loadConfig } from "../src/config.js";

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function clientWith(replies: Reply[], seen: RequestInit[] = []) {
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init ?? {});
    const reply = replies.shift() ?? { status: 500 };
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json", ...reply.headers },
    });
  }) as typeof fetch;
  return new FlexFilesClient(loadConfig({ FLEXFILES_API_KEY: "ff_key" }), fetchImpl);
}

const envelope = (status: number, message: string) => ({ status: false, statusCode: status, message, data: null });

describe("FlexFilesClient", () => {
  it("never follows redirects on keyed requests", async () => {
    const seen: RequestInit[] = [];
    const client = clientWith([{ status: 302, headers: { Location: "https://elsewhere.example" } }], seen);
    await expect(client.authCheck()).rejects.toThrow(/unexpected redirect/);
    expect(seen[0]!.redirect).toBe("manual");
    expect((seen[0]!.headers as Record<string, string>)["X-Api-Key"]).toBe("ff_key");
  });

  it("adds the pricing link to a no-API-access answer", async () => {
    const client = clientWith([{ status: 403, body: envelope(403, "API access isn't included in your plan.") }]);
    await expect(client.authCheck()).rejects.toThrow(`API access isn't included in your plan. Plans with API access: ${PRICING_URL}`);
  });

  it("waits out a short 429 once on reads, then reports it", async () => {
    const limited = { status: 429, body: envelope(429, "Too many requests."), headers: { "Retry-After": "0" } };
    const ok = { status: 200, body: { status: true, statusCode: 200, data: { conversionId: "c1", status: "queued" } } };
    expect(await clientWith([limited, ok]).getConversion("c1")).toEqual({ conversionId: "c1", status: "queued" });

    const error = await clientWith([limited, limited]).getConversion("c1").catch((caught) => caught);
    expect(error).toBeInstanceOf(FlexFilesApiError);
    expect(error.message).toBe("Too many requests. Try again in 0 seconds.");
  });

  it("doesn't resend an upload after a 429", async () => {
    const seen: RequestInit[] = [];
    const client = clientWith([{ status: 429, body: envelope(429, "Slow down."), headers: { "Retry-After": "0" } }], seen);
    await expect(client.createConversion(new FormData())).rejects.toThrow(/Slow down/);
    expect(seen).toHaveLength(1);
  });

  it("treats an error envelope as an error even with HTTP 200", async () => {
    await expect(clientWith([{ status: 200, body: envelope(200, "Something odd") }]).authCheck()).rejects.toThrow("Something odd");
  });

  it("explains an unreachable API", async () => {
    const client = new FlexFilesClient(loadConfig({ FLEXFILES_API_KEY: "k" }), (async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.flexfiles.io") });
    }) as typeof fetch);
    await expect(client.authCheck()).rejects.toThrow("Could not reach FlexFiles at api.flexfiles.io: getaddrinfo ENOTFOUND api.flexfiles.io");
  });

  it("asks for the tool list without the key", async () => {
    const seen: RequestInit[] = [];
    await clientWith([{ status: 200, body: { status: true, statusCode: 200, data: [] } }], seen).listTools();
    expect((seen[0]!.headers as Record<string, string>)["X-Api-Key"]).toBeUndefined();
  });
});
