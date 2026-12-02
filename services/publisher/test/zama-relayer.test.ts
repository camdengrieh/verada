import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { readConfig } from "../src/env.js";
import { config, json } from "./helpers.js";

const KEY = "test-relayer-key-do-not-log";
type Call = { url: string; init: RequestInit };

function setup(over: Record<string, string | undefined> = {}, respond?: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const relayerFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    if (respond) return respond(call);
    return json({ status: "succeeded", response: { ok: true } });
  });
  const logs: string[] = [];
  const app = createApp({
    config: config({ ZAMA_RELAYER_API_KEY: KEY, ...over }),
    relayerFetch: relayerFetch as typeof fetch,
    log: (level, msg, data) => logs.push(JSON.stringify({ level, msg, ...data })),
  });
  return { app, calls, logs };
}

const headersOf = (c: Call) => c.init.headers as Record<string, string>;

describe("Zama relayer proxy", () => {
  it("forwards GET v2/keyurl to the mainnet relayer with the API key", async () => {
    const { app, calls } = setup();
    const r = await app.request("/api/zama-relayer/v2/keyurl", {
      headers: { "zama-sdk-version": "3.7.1", "zama-sdk-name": "@zama-fhe/sdk", cookie: "a=b", "x-forwarded-for": "1.2.3.4" },
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: "succeeded", response: { ok: true } });
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://relayer.mainnet.zama.org/v2/keyurl");
    expect(calls[0]!.init.method).toBe("GET");
    const h = headersOf(calls[0]!);
    expect(h["x-api-key"]).toBe(KEY);
    expect(h["zama-sdk-version"]).toBe("3.7.1");
    expect(h.cookie).toBeUndefined();
    expect(h["x-forwarded-for"]).toBeUndefined();
  });

  it("uses ZAMA_RELAYER_URL as the upstream base", async () => {
    const { app, calls } = setup({ ZAMA_RELAYER_URL: "https://relayer.example/" });
    await app.request("/api/zama-relayer/v2/keyurl");
    expect(calls[0]!.url).toBe("https://relayer.example/v2/keyurl");
  });

  it("forwards input-proof POST and job polling, passing status, body and Retry-After through", async () => {
    const { app, calls } = setup({}, (call) => {
      if (call.init.method === "POST") {
        return new Response(JSON.stringify({ status: "queued", requestId: "r1", result: { jobId: "job-1" } }), {
          status: 202,
          headers: { "content-type": "application/json", "retry-after": "2" },
        });
      }
      return json({ status: "succeeded", requestId: "r1", result: { handles: [] } });
    });
    const payload = JSON.stringify({ contractAddress: "0x01", ciphertextWithInputVerification: "00" });
    const post = await app.request("/api/zama-relayer/v2/input-proof", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    expect(post.status).toBe(202);
    expect(post.headers.get("retry-after")).toBe("2");
    expect(await post.json()).toMatchObject({ result: { jobId: "job-1" } });
    expect(calls[0]!.url).toBe("https://relayer.mainnet.zama.org/v2/input-proof");
    expect(new TextDecoder().decode(calls[0]!.init.body as ArrayBuffer)).toBe(payload);
    expect(headersOf(calls[0]!)["content-type"]).toBe("application/json");

    const poll = await app.request("/api/zama-relayer/v2/input-proof/job-1");
    expect(poll.status).toBe(200);
    expect(calls[1]!.url).toBe("https://relayer.mainnet.zama.org/v2/input-proof/job-1");
    expect(calls[1]!.init.method).toBe("GET");
  });

  it("forwards user-decrypt (v2 and v3) and their polling", async () => {
    const { app, calls } = setup();
    for (const op of ["v2/user-decrypt", "v3/user-decrypt"]) {
      const r = await app.request(`/api/zama-relayer/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(r.status).toBe(200);
      expect((await app.request(`/api/zama-relayer/${op}/abc_123`)).status).toBe(200);
    }
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "POST https://relayer.mainnet.zama.org/v2/user-decrypt",
      "GET https://relayer.mainnet.zama.org/v2/user-decrypt/abc_123",
      "POST https://relayer.mainnet.zama.org/v3/user-decrypt",
      "GET https://relayer.mainnet.zama.org/v3/user-decrypt/abc_123",
    ]);
  });

  it("passes upstream errors through unchanged and never logs the key", async () => {
    const { app, logs } = setup({}, () =>
      json({ status: "failed", requestId: "", error: { message: "Unauthorized. Missing or invalid Zama API Key", label: "unauthorized" } }, 403),
    );
    const r = await app.request("/api/zama-relayer/v2/keyurl");
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { label: "unauthorized" } });
    expect(logs.join("\n")).not.toContain(KEY);
    expect(logs.join("\n")).toContain("rejected");
  });

  it("refuses endpoints the browser does not need", async () => {
    const { app, calls } = setup();
    for (const path of ["v2/public-decrypt", "v2/delegated-user-decrypt", "v1/keyurl", "v2/keyurl/x", "v2/input-proof/a%2Fb", "v2/input-proof/a/b"]) {
      const r = await app.request(`/api/zama-relayer/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(r.status, path).toBe(404);
    }
    expect((await app.request("/api/zama-relayer/v2/keyurl", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(405);
    expect((await app.request("/api/zama-relayer/v2/input-proof")).status).toBe(405);
    // Dot segments are resolved before routing, so they cannot reach an unlisted endpoint.
    expect((await app.request("/api/zama-relayer/v2/input-proof/../../v2/public-decrypt", { method: "POST" })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("answers a readable 503 without an API key", async () => {
    const { app, calls } = setup({ ZAMA_RELAYER_API_KEY: undefined });
    const r = await app.request("/api/zama-relayer/v2/keyurl");
    expect(r.status).toBe(503);
    const body = (await r.json()) as { status: string; error: { label: string; message: string } };
    expect(body.status).toBe("failed");
    expect(body.error.label).toBe("relayer_not_configured");
    expect(body.error.message).toMatch(/API key/);
    expect(calls).toHaveLength(0);
  });

  it("caps the body size and requires JSON", async () => {
    const { app, calls } = setup({ ZAMA_PROXY_MAX_BODY_BYTES: "1024" });
    const big = await app.request("/api/zama-relayer/v2/input-proof", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: "a".repeat(2000) }),
    });
    expect(big.status).toBe(413);
    const text = await app.request("/api/zama-relayer/v2/input-proof", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect(text.status).toBe(415);
    expect(calls).toHaveLength(0);
  });

  it("rate limits per IP with a relayer-shaped 429", async () => {
    const { app } = setup({ ZAMA_PROXY_RATE_LIMIT_RPS: "1", ZAMA_PROXY_RATE_LIMIT_BURST: "2" });
    const from = (ip: string) => app.request("/api/zama-relayer/v2/keyurl", { headers: { "x-forwarded-for": ip } });
    expect((await from("10.0.0.1")).status).toBe(200);
    expect((await from("10.0.0.1")).status).toBe(200);
    const limited = await from("10.0.0.1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(await limited.json()).toMatchObject({ status: "failed", error: { label: "rate_limited" } });
    expect((await from("10.0.0.2")).status).toBe(200);
  });

  it("answers 502 when the relayer is unreachable", async () => {
    const { app, logs } = setup({}, () => {
      throw new TypeError("fetch failed");
    });
    const r = await app.request("/api/zama-relayer/v2/keyurl");
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: { label: "relayer_unreachable" } });
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("allows the SDK's headers in CORS preflight and sets the origin on responses", async () => {
    const { app } = setup({ CORS_ALLOWED_ORIGINS: "https://*.eth.limo" });
    const pre = await app.request("/api/zama-relayer/v2/input-proof", {
      method: "OPTIONS",
      headers: { origin: "https://varada.eth.limo", "access-control-request-method": "POST", "access-control-request-headers": "content-type,zama-sdk-version,zama-sdk-name" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://varada.eth.limo");
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/zama-sdk-version/);
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/zama-sdk-name/);
    const r = await app.request("/api/zama-relayer/v2/keyurl", { headers: { origin: "https://varada.eth.limo" } });
    expect(r.headers.get("access-control-allow-origin")).toBe("https://varada.eth.limo");
    const bad = await app.request("/api/zama-relayer/v2/keyurl", { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403);
  });

  it("reads proxy settings from the environment", () => {
    const c = readConfig({ ZAMA_RELAYER_API_KEY: "k", ZAMA_PROXY_MAX_BODY_BYTES: "4096" }).zamaProxy;
    expect(c).toEqual({ upstreamUrl: undefined, apiKey: "k", maxBodyBytes: 4096, rateRps: 2, rateBurst: 60 });
  });
});
