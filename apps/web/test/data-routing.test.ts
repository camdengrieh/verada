import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, PrivateRpcConfig } from "@/lib/config";
import { createDeps } from "@/lib/data";
import { PrivateRpc, PrivateRpcUnavailableError, type WorkerLike } from "@/lib/private-rpc";

const cfg: PrivateRpcConfig = { network: "nym", rpcUrls: ["https://rpc.example"] };
const app = { indexerUrls: ["https://indexer.example"], privateRpc: cfg } as unknown as AppConfig;
const alice = "0x00000000000000000000000000000000000000a1" as const;

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Direct fetch used for the bootstrap chain check and for direct indexer requests. */
function directFetch() {
  const calls: string[] = [];
  const f = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://indexer.example")) return json({ items: [], nextCursor: null });
    const req = JSON.parse(String(init?.body)) as { id: number };
    return json({ jsonrpc: "2.0", id: req.id, result: "0x1" });
  });
  return { f: f as unknown as typeof fetch, calls };
}

/** A worker whose fetches either answer the indexer or reject, by `mode`. */
function worker(mode: "ok" | "reject") {
  const calls: string[] = [];
  const w: WorkerLike = {
    ready: Promise.resolve(),
    fetch: vi.fn(async (input: unknown) => {
      calls.push(String(input));
      if (mode === "reject") throw new Error("kps.exchange.failed");
      return json({ items: [{ address: alice }], nextCursor: null });
    }) as unknown as WorkerLike["fetch"],
    close: vi.fn(),
  };
  return { w, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("indexer routing through the anon network", () => {
  it("goes through the worker while the private RPC is ready and the preference is on", async () => {
    const { w, calls } = worker("ok");
    const direct = directFetch();
    vi.stubGlobal("fetch", direct.f);
    const rpc = new PrivateRpc(cfg, { factory: async () => w, directFetch: direct.f });
    await rpc.start();
    const deps = createDeps(app, rpc, () => true);
    await deps.indexer.tokens({ limit: 5 });
    expect(calls.some((u) => u.startsWith("https://indexer.example"))).toBe(true);
    expect(direct.calls.filter((u) => u.startsWith("https://indexer.example"))).toHaveLength(0);
    expect(rpc.indexerDirectFallback).toBe(false);
  });

  it("goes direct, and says so, while the private RPC is failed", async () => {
    const direct = directFetch();
    vi.stubGlobal("fetch", direct.f);
    const bad: WorkerLike = { ready: Promise.reject(new Error("mixnet down")), fetch: vi.fn(), close: vi.fn() };
    bad.ready.catch(() => {});
    const rpc = new PrivateRpc(cfg, { factory: async () => bad, directFetch: direct.f });
    await rpc.start().catch(() => {});
    expect(rpc.getStatus().state).toBe("failed");
    const deps = createDeps(app, rpc, () => true);
    await deps.indexer.tokens({ limit: 5 });
    expect(direct.calls.filter((u) => u.startsWith("https://indexer.example"))).toHaveLength(1);
    expect(bad.fetch).not.toHaveBeenCalled();
    expect(rpc.indexerDirectFallback).toBe(true);
    // Account-scoped chain reads still fail closed.
    await expect(rpc.fetch("https://rpc.example", {}, { kind: "account", address: alice })).rejects.toBeInstanceOf(PrivateRpcUnavailableError);
  });

  it("retries a routed request directly once when the worker rejects it", async () => {
    const { w, calls } = worker("reject");
    const direct = directFetch();
    vi.stubGlobal("fetch", direct.f);
    const rpc = new PrivateRpc(cfg, { factory: async () => w, directFetch: direct.f });
    await rpc.start();
    const listener = vi.fn();
    rpc.subscribe(listener);
    const deps = createDeps(app, rpc, () => true);
    const page = await deps.indexer.tokens({ limit: 5 });
    expect(page.items).toEqual([]);
    expect(calls.filter((u) => u.startsWith("https://indexer.example"))).toHaveLength(1);
    expect(direct.calls.filter((u) => u.startsWith("https://indexer.example"))).toHaveLength(1);
    expect(rpc.indexerDirectFallback).toBe(true);
    expect(listener).toHaveBeenCalled();
  });

  it("never uses the worker when the preference is off", async () => {
    const { w, calls } = worker("ok");
    const direct = directFetch();
    vi.stubGlobal("fetch", direct.f);
    const rpc = new PrivateRpc(cfg, { factory: async () => w, directFetch: direct.f });
    const deps = createDeps(app, rpc, () => false);
    await deps.indexer.tokens({ limit: 5 });
    expect(calls).toHaveLength(0);
    expect(direct.calls.filter((u) => u.startsWith("https://indexer.example"))).toHaveLength(1);
    expect(rpc.indexerDirectFallback).toBe(false);
  });
});
