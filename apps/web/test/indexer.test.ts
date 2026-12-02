import { describe, expect, it, vi } from "vitest";
import { subscribeActivity } from "@/lib/activity-stream";
import { IndexerClient, catalogCauseChunks, toPage, toToken } from "@/lib/indexer";
import { loadTokens, type DataDeps } from "@/lib/data";
import { envDefaults } from "@/lib/config";

const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const F = (fn: unknown) => fn as typeof fetch;

// The 32 cause ids of $MUDRA's epoch 133 ballot on mainnet (`/api/epochs/<token>/133` options).
const BALLOT_133 = [
  "0x460aeefd54e0813552e28639bce4e017fc5ba25bcd28097aaf50652798b87041", "0xc7f7901b41ac312da7c067187512014c351bfe1a2eb6cabc2369e7d7ef4f37bc",
  "0x505fab3ac709d2849665f91c235acb4eeda0792a25c4e6595f14f030b7bfe3f6", "0x3f40e77ae1c39d3dfbe247648f53010f6258db20b5a149e9b948ddb9dacbb882",
  "0x38a2e594f8a8d533c6430b738bdbd3db5cffd3d077091c6b4df5d84f703a5209", "0x6b8fd63e130fd23d0dc2a52eeb1a9c3a32e8db9030938bc8ab83c5d1041e6bb5",
  "0x7fbc62aae7b20f7c1531c4a197adda6b24e1d06273fc5f07fc7744dba73000cc", "0x777ac8358e284bb73a9d528911ead11b35d82951f649e59f64210b06d3124f9c",
  "0x757ef5678f83a35f5e88643020f403d67a28f16a4a8977da4d0265779dcfae8d", "0x5fc8e90758676188810abad7508c5fa9b264c7fa4e608ba749126637fafc7ff3",
  "0x40331ed2d6efc81ed0848950f2cca180734eec9e366cd5ed1c6f76a19881a517", "0x6cc06ea5c0f43b95e21dc14613383d017acf51d8ded5e6c2ab682eb3e1f1c5b8",
  "0xb9138ffe589f889e8ef2124591d3aada9f3d92d155d239b3c18447e46220e72e", "0x9c4ea9fbfbba837fa4e9e73b6f5584375f5aeb5deebd42814a3dcbc2d44a9e02",
  "0x97364a03edee60d17a7e6a61b1c789c11209955b84b189d3556693d51f052455", "0x5ed5c0cf48494057110d0f959ffa0ceb1a60b18923aaf2d674041e5651822c4e",
  "0x007af602dc45ec92a999d0ef8bda9330886d62cb3ffd0ada76f8ac1f4685a936", "0x22fd93203746d37533a2d9612abb8f69d2fefb5d5d24d7f266e314e56cf93782",
  "0x511cd93afae11042ff4ae95bd7ee2235de4e68e51e82a3edc9f2b68e24b1f7a8", "0x3c08738ffd6c2a089026a9be5c5dd5a65460a18015d4b63518086eb95ef652e4",
  "0x042c8147e9587eb2a9daf6c296d319c93756387f52c9d17c34e7a93764e31f64", "0x6198f8f9f64875a25b50505bd38659f8a9236e89b7a959a5f4beb0f2e29604b7",
  "0x24d96e017dc26d2e6fe308b7a102bbaea70d66311da74b9a8cf832cc94c45ef6", "0xbed358e8edb09bda6e844e9b868e7cf87deca1587ad2a70bf1bb34450efb1ce6",
  "0xeafdad7c5d17c2ec08d103f38f16ce4fc6b76a946c1969d40d2ab9e844dcb8ce", "0xefeae4955e5d30e7690c9e2a441e211ed9c630f9177106a105d6ce64c1849c84",
  "0x93419f05ec054200325cf308f93f6ed85667aa5a037ee3d3d0b934f858e26447", "0x5ae0b61e9b631f2931fddc283cb150eb76c43bacba94f7c16f56960c52cedab7",
  "0x249d83f1c9bb032ec3f6fdb71f000b74566a0d1ffb937e61532c8793a62080c8", "0xc539b22fcb8eb88ea10c57a2b09c0f89271a6bfa2d61e338145a15312bc6b436",
  "0x4e77e963f98859f87ffce30bf080ad975f9139cf670638218e7e544d92c6161e", "0xca2b325947203e0c4069d22ddaba7f94db446ac769e27b286ca82dae6672d9dd",
];

describe("IndexerClient.catalogCauses", () => {
  // The indexer refuses URLs over MAX_URL_LENGTH (2048) with 414, counting origin and path.
  const ORIGIN = "https://d37zzxh0cpheuu.cloudfront.net";
  const indexerLike = () =>
    vi.fn(async (url: string) => {
      if (url.length > 2048) return res({ error: "uri_too_long" }, 414);
      const ids = new URL(url).searchParams.get("ids")!.split(",");
      return res({ items: ids.map((causeId, i) => ({ causeId, orgId: `0x${"31".repeat(9)}${"00".repeat(23)}`, name: `Charity ${causeId.slice(2, 8)}`, label: `charity-${i}` })) });
    });

  it("names every option of a full 32-option ballot without a URL the indexer refuses", async () => {
    const fn = indexerLike();
    const c = new IndexerClient([ORIGIN], { fetchImpl: F(fn) });
    const names = await c.catalogCauses(BALLOT_133);
    expect(names.size).toBe(32);
    for (const id of BALLOT_133) expect(names.get(id)?.name).toBe(`Charity ${id.slice(2, 8)}`);
    expect(fn.mock.calls.length).toBeGreaterThan(1);
    for (const [url] of fn.mock.calls) expect((url as string).length).toBeLessThanOrEqual(2048);
  });

  it("would have been refused as one request (the bug: every option showed its hex id)", () => {
    const one = `${ORIGIN}/api/catalog/causes?${new URLSearchParams({ ids: BALLOT_133.join(",") })}`;
    expect(one.length).toBeGreaterThan(2048);
  });

  it("splits by encoded length and the route's 50-id cap, keeping every id once", () => {
    const many = Array.from({ length: 120 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}`);
    const chunks = catalogCauseChunks(many);
    expect(chunks.flat()).toEqual(many);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(50);
      expect(encodeURIComponent(ch.join(",")).length).toBeLessThanOrEqual(1400);
    }
    expect(catalogCauseChunks([])).toEqual([]);
  });
});

describe("IndexerClient.catalogPool", () => {
  it("reads the pool size, and treats a reply without one as unknown rather than empty", async () => {
    const ok = new IndexerClient(["https://a.test"], { fetchImpl: F(vi.fn(async () => res({ poolSize: 0, buckets: [] }))) });
    expect(await ok.catalogPool([], [])).toBe(0);
    const odd = new IndexerClient(["https://a.test"], { fetchImpl: F(vi.fn(async () => res({ buckets: [] }))) });
    expect(await odd.catalogPool(["hunger"], [])).toBeNull();
  });
});

describe("IndexerClient", () => {
  it("fails over on network errors and 5xx, then sticks to the working URL", async () => {
    const fn = vi.fn(async (url: string) => {
      if (url.startsWith("https://a")) throw new Error("down");
      if (url.startsWith("https://b")) return res({}, 503);
      return res({ items: [{ address: "0x1", name: "N", symbol: "S" }], nextCursor: "n" });
    });
    const c = new IndexerClient(["https://a.test", "https://b.test", "https://c.test"], { fetchImpl: F(fn) });
    const page = await c.tokens({ limit: 5 });
    expect(page.items[0]?.symbol).toBe("S");
    expect(page.nextCursor).toBe("n");
    expect(fn.mock.calls[0]?.[0]).toBe("https://a.test/api/tokens?limit=5");
    fn.mockClear();
    await c.tokens();
    expect(fn.mock.calls[0]?.[0]).toBe("https://c.test/api/tokens");
  });

  it("does not fail over on 404 and maps it to null", async () => {
    const fn = vi.fn(async () => res({}, 404));
    const c = new IndexerClient(["https://a.test", "https://b.test"], { fetchImpl: F(fn) });
    expect(await c.token("0x1")).toBeNull();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("sends activity filters", async () => {
    const fn = vi.fn(async (_url: string) => res({ items: [{ id: "1", kind: "launch", amount: "10" }] }));
    const c = new IndexerClient(["https://a.test"], { fetchImpl: F(fn) });
    const page = await c.activity({ kind: "fees", token: "0x1", cursor: "x" });
    expect(String(fn.mock.calls[0]?.[0])).toBe("https://a.test/api/activity?kind=fees&token=0x1&cursor=x");
    expect(page.items[0]?.data).toEqual({ amount: "10" });
  });

  it("parses tolerant page shapes", () => {
    expect(toPage([{ address: "0x1" }], toToken).items).toHaveLength(1);
    expect(toPage({ tokens: [{ address: "0x1" }, { bad: 1 }] }, toToken).items).toHaveLength(1);
    expect(toPage(null, toToken)).toEqual({ items: [], nextCursor: null });
  });
});

describe("loadTokens fallback", () => {
  it("uses the indexer, and rethrows its error when the chain fallback also fails", async () => {
    const ok = { indexer: { tokens: async () => ({ items: [{ address: "0x1", name: "", symbol: "" }], nextCursor: null }) }, chain: () => { throw new Error("x"); } } as unknown as DataDeps;
    expect((await loadTokens(envDefaults(), ok)).source).toBe("indexer");
    const down = { indexer: { tokens: async () => { throw new Error("indexer down"); } }, chain: () => { throw new Error("no rpc"); } } as unknown as DataDeps;
    await expect(loadTokens(envDefaults(), down)).rejects.toThrow("indexer down");
  });

  it("falls back to chain reads when the indexer is down", async () => {
    const down = {
      indexer: { tokens: async () => { throw new Error("indexer down"); } },
      chain: () => ({ getLogs: async () => [], readContract: async () => "" }),
    } as unknown as DataDeps;
    const cfg = { ...envDefaults(), factoryAddress: "0x00000000000000000000000000000000000000aa" as const };
    expect(await loadTokens(cfg, down)).toEqual({ data: [], source: "chain" });
  });
});

describe("subscribeActivity", () => {
  it("polls when EventSource is unavailable and only emits new items", async () => {
    vi.useFakeTimers();
    const pages = [[{ id: "1", kind: "launch" }], [{ id: "2", kind: "fees" }, { id: "1", kind: "launch" }]];
    let n = 0;
    const fn = vi.fn(async () => res({ items: pages[Math.min(n++, 1)] }));
    const c = new IndexerClient(["https://a.test"], { fetchImpl: F(fn) });
    const got: string[] = [];
    const stop = subscribeActivity(c, { onItems: (i) => got.push(...i.map((x) => x.id)), pollMs: 1000, eventSourceImpl: undefined });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1100);
    stop();
    vi.useRealTimers();
    expect(got).toEqual(["2"]);
  });

  it("drops from SSE to polling after repeated errors", async () => {
    class FakeES {
      static last: FakeES;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(readonly url: string) { FakeES.last = this; }
      listeners: Record<string, (e: MessageEvent) => void> = {};
      addEventListener(t: string, fn: (e: MessageEvent) => void) { this.listeners[t] = fn; }
      close() { this.closed = true; }
    }
    const c = new IndexerClient(["https://a.test"], { fetchImpl: F(async () => res({ items: [] })) });
    const modes: string[] = [];
    const items: string[] = [];
    const stop = subscribeActivity(c, { onItems: (i) => items.push(...i.map((x) => x.id)), onMode: (m) => modes.push(m), maxSseErrors: 2, eventSourceImpl: FakeES as unknown as typeof EventSource });
    expect(FakeES.last.url).toBe("https://a.test/api/activity/stream");
    FakeES.last.listeners.activity?.({ data: JSON.stringify({ id: "9", kind: "vote" }), lastEventId: "9" } as MessageEvent);
    FakeES.last.onerror?.();
    FakeES.last.onerror?.();
    stop();
    expect(items).toEqual(["9"]);
    expect(modes).toEqual(["sse", "polling"]);
    expect(FakeES.last.closed).toBe(true);
  });
});

describe("indexer row shapes", () => {
  it("maps real token, activity and cause rows", async () => {
    const { toToken, toActivity, toCause, label } = await import("@/lib/indexer");
    const t = toToken({ address: "0x1234567890abcdef1234567890abcdef12345678", metadataUri: "bzz://x" });
    expect(t?.metadataURI).toBe("bzz://x");
    expect(label(t!)).toBe("0x1234...5678");
    expect(toActivity({ id: "1", kind: "launch", timestamp: "1700000000" })?.timestamp).toBe(1700000000);
    expect(toCause({ id: "0xa", name: "A", orgId: null, address: null, isDeployed: false })).toMatchObject({ causeId: "0xa", orgId: null });
    expect(toCause({ causeId: "0xb", payout: "0x1", active: true })).toMatchObject({ causeId: "0xb", address: "0x1", isDeployed: true });
  });
});

describe("subscribeActivity named events", () => {
  it("delivers named activity events and re-baselines on reset", async () => {
    class FakeES {
      static last: FakeES;
      onmessage: unknown = null;
      onerror: (() => void) | null = null;
      listeners: Record<string, (e: MessageEvent) => void> = {};
      constructor(readonly url: string) { FakeES.last = this; }
      addEventListener(t: string, fn: (e: MessageEvent) => void) { this.listeners[t] = fn; }
      close() {}
    }
    const fn = vi.fn(async () => res({ items: [{ id: "5", kind: "launch" }] }));
    const c = new IndexerClient(["https://a.test"], { fetchImpl: F(fn) });
    const got: string[] = [];
    const stop = subscribeActivity(c, { onItems: (i) => got.push(...i.map((x) => x.id)), eventSourceImpl: FakeES as unknown as typeof EventSource });
    FakeES.last.listeners.activity?.({ data: JSON.stringify({ id: "7", kind: "fees" }), lastEventId: "7" } as MessageEvent);
    FakeES.last.listeners.reset?.({ data: "{}" } as MessageEvent);
    await new Promise((r) => setTimeout(r, 0));
    FakeES.last.listeners.activity?.({ data: JSON.stringify({ id: "5", kind: "launch" }), lastEventId: "5" } as MessageEvent);
    FakeES.last.listeners.activity?.({ data: JSON.stringify({ id: "8", kind: "vote" }), lastEventId: "8" } as MessageEvent);
    stop();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(got).toEqual(["7", "8"]);
  });
});

describe("profile, epoch and takeover routes", () => {
  it("parses token detail with a profile, and builds one from list-level fields", async () => {
    const { toTokenDetail } = await import("@/lib/indexer");
    const d = toTokenDetail({
      address: "0x1",
      label: "pepe",
      profile: { label: "pepe", controller: "0xc", editor: `0x${"0".repeat(40)}`, logoRef: `0x${"0".repeat(64)}`, suppressed: false, textRecords: { url: "https://x", empty: "" } },
      shortlist: ["0xa"],
      focus: { categoryMask: "12", regionMask: 3, categories: ["hunger", "children-youth"], regions: ["africa", "asia"] },
    });
    expect(d?.profile).toMatchObject({ label: "pepe", controller: "0xc", editor: null, logoRef: null, textRecords: { url: "https://x" } });
    expect(d?.shortlist).toEqual(["0xa"]);
    expect(d?.focus).toEqual({ categoryMask: "12", regionMask: 3, categories: ["hunger", "children-youth"], regions: ["africa", "asia"] });
    const flat = toTokenDetail({ address: "0x1", label: "pepe", controller: "0xc", logoRef: `0x${"ab".repeat(32)}` });
    expect(flat?.profile).toMatchObject({ label: "pepe", controller: "0xc", logoRef: `0x${"ab".repeat(32)}` });
    expect(flat?.shortlist).toBeNull();
    expect(flat?.focus).toBeNull();
    expect(flat?.ballotSize).toBeNull();
  });

  it("parses a token's ballot size and rejects out-of-range values", async () => {
    const { toTokenDetail, toEpochDetail } = await import("@/lib/indexer");
    const at = (ballotSize: unknown) => toTokenDetail({ address: "0x1", ballotSize })?.ballotSize;
    expect(at({ cap: 30, choice: 9, size: 9, choiceEffectiveFrom: "6" })).toEqual({ cap: 30, choice: 9, size: 9, choiceEffectiveFrom: "6" });
    expect(at({ cap: 32, choice: 0, size: 32, choiceEffectiveFrom: null })).toEqual({ cap: 32, choice: 0, size: 32, choiceEffectiveFrom: null });
    expect(at({ cap: 33, choice: 0, size: 32 })).toBeNull();
    expect(at({ cap: 32, choice: 1, size: 32 })).toBeNull();
    expect(at({ cap: 32, choice: 0, size: 1 })).toBeNull();
    expect(at(undefined)).toBeNull();
    expect(toEpochDetail({ epoch: "2", prepared: true, ballotSize: 8 })?.ballotSize).toBe(8);
  });

  it("parses the epoch schedule fields and leaves them undefined from an older indexer", async () => {
    const { toEpochDetail } = await import("@/lib/indexer");
    expect(toEpochDetail({ epoch: "7", start: 1000, end: 3700, votingOpensAt: 2800, length: 2700, votingWindow: 900, holdWindow: 2700 })).toMatchObject({
      start: 1000,
      end: 3700,
      votingOpensAt: 2800,
      length: 2700,
      votingWindow: 900,
      holdWindow: 2700,
    });
    expect(toEpochDetail({ epoch: "7", start: 1000, end: 3700 })).toMatchObject({ votingOpensAt: undefined, length: undefined });
    // The indexer sends big values as strings.
    expect(toEpochDetail({ epoch: "7", votingOpensAt: "2800" })?.votingOpensAt).toBe(2800);
  });

  it("tolerates epochs without a poll and normalizes takeover states", async () => {
    const { toEpochDetail, toTakeover, takeoverStateName } = await import("@/lib/indexer");
    expect(toEpochDetail({ epoch: 3 })).toMatchObject({ epoch: "3", options: [], poll: null, prepared: false });
    expect(toEpochDetail({ epoch: 3, prepared: true, poolSize: 120 })).toMatchObject({ prepared: true, poolSize: "120" });
    expect(toEpochDetail({ epoch: "4", poll: { opened: true, counts: [1, "2"], ballotCount: "2" } })?.poll).toMatchObject({ counts: ["1", "2"], ballotCount: 2, isFinal: false });
    expect(takeoverStateName(4)).toBe("Succeeded");
    expect(takeoverStateName("closing")).toBe("Closing");
    expect(toTakeover({ proposalId: 2, forWeight: "5", state: "Active" })).toMatchObject({ proposalId: "2", forWeight: "5", againstWeight: "0", state: "Active" });
  });

  it("requests by-label, takeovers and quote assets, mapping 404 to null", async () => {
    const fn = vi.fn(async (url: string) => {
      if (url.includes("/by-label/")) return res({}, 404);
      if (url.includes("/api/takeovers/")) return res({ items: [{ proposalId: "1" }] });
      return res({ items: [{ asset: "0xa", kind: 0, active: true }] });
    });
    const c = new IndexerClient(["https://a.test"], { fetchImpl: F(fn) });
    expect(await c.tokenByLabel("pepe")).toBeNull();
    expect(fn.mock.calls[0]?.[0]).toBe("https://a.test/api/tokens/by-label/pepe");
    expect(await c.takeovers("0x1")).toHaveLength(1);
    expect((await c.quoteAssets())[0]).toMatchObject({ asset: "0xa", active: true });
    expect(fn.mock.calls[2]?.[0]).toBe("https://a.test/quote-assets?active=true");
  });
});

describe("no indexer configured", () => {
  it("constructs, and fails each request instead of throwing while the app renders", async () => {
    const fetchImpl = vi.fn();
    const client = new IndexerClient([], { fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(client.get("/api/tokens")).rejects.toThrow("No indexer configured");
    expect(await client.health()).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("activity stream without an indexer", () => {
  it("opens no EventSource and polls nothing", () => {
    const ES = vi.fn();
    const client = new IndexerClient([]);
    const activity = vi.spyOn(client, "activity");
    const stop = subscribeActivity(client, { onItems: () => {}, eventSourceImpl: ES as unknown as typeof EventSource });
    expect(ES).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    stop();
  });
});
