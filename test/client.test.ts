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
    await expect(client.authCheck()).rejects.toThrow(`API access isn't included in your plan. Compare plans: ${PRICING_URL}`);
  });

  it("names the Business plan when a plan doesn't include document requests", async () => {
    const message = "Document requests are not available on your current plan. Please upgrade to unlock this feature.";
    const client = clientWith([{ status: 403, body: envelope(403, message) }]);
    await expect(client.authCheck()).rejects.toThrow(`${message} Document requests come with the Business plan. Compare plans: ${PRICING_URL}`);
  });

  it("says once to try again on a server error", async () => {
    const said = await clientWith([{ status: 502, body: envelope(502, "The reminder could not be sent. Try again later.") }]).authCheck().catch((e) => e.message);
    expect(said).toBe("The reminder could not be sent. Try again later. (HTTP 502)");
    const bare = await clientWith([{ status: 500, body: "<html>oops</html>" }]).authCheck().catch((e) => e.message);
    expect(bare).toBe("FlexFiles had a server error. Try again shortly. (HTTP 500)");
  });

  it("points at FLEXFILES_API_URL when a 404 isn't the API's", async () => {
    const said = await clientWith([{ status: 404, body: "<html>Not Found</html>" }]).authCheck().catch((e) => e.message);
    expect(said).toMatch(/Check FLEXFILES_API_URL: it should end in \/api\/v1/);
    const apiNotFound = await clientWith([{ status: 404, body: envelope(404, "Conversion not found.") }]).getConversion("x").catch((e) => e.message);
    expect(apiNotFound).toBe("Conversion not found.");
  });

  it("waits out a short 429 once on reads, then reports it", async () => {
    const limited = { status: 429, body: envelope(429, "Too many requests."), headers: { "Retry-After": "0" } };
    const ok = { status: 200, body: { status: true, statusCode: 200, data: { conversionId: "c1", status: "queued" } } };
    expect(await clientWith([limited, ok]).getConversion("c1")).toEqual({ conversionId: "c1", status: "queued" });

    const error = await clientWith([limited, limited]).getConversion("c1").catch((caught) => caught);
    expect(error).toBeInstanceOf(FlexFilesApiError);
    expect(error.message).toBe("Too many requests. Try again in 0 seconds.");
  });

  it("doesn't add the limiter's wait to a 429 that isn't rate limiting", async () => {
    const rule = { status: 429, body: envelope(429, "You already sent a reminder in the last 24 hours"), headers: { "Retry-After": "54" } };
    const said = await clientWith([rule]).remindDocumentRequest("r1", "p1").catch((e) => e.message);
    expect(said).toBe("You already sent a reminder in the last 24 hours.");
    const limited = { status: 429, body: envelope(429, "Too many requests. Please wait before retrying."), headers: { "Retry-After": "43" } };
    const wait = await clientWith([limited]).remindDocumentRequest("r1", undefined).catch((e) => e.message);
    expect(wait).toBe("Too many requests. Please wait before retrying. Try again in 43 seconds.");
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
