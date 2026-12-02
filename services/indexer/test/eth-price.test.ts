import { describe, expect, it } from "vitest";
import { readApiConfig } from "../src/api/config";
import {
  ETH_PRICE_SOURCES,
  createEthPriceFeed,
  ethPriceSourcesFor,
  usdPerEthAtTick,
  v3PoolEthPriceSource,
  type PoolReader,
} from "../src/api/eth-price";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gecko = (usd: unknown) => json({ ethereum: { usd } });
const coinbase = (amount: unknown) => json({ data: { amount, base: "ETH", currency: "USD" } });

/** A fetch that answers per host from a mutable table and counts calls; never touches the network. */
function fakeFetch(table: { gecko?: () => Response | Promise<Response>; coinbase?: () => Response | Promise<Response> }) {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    const h = u.includes("coingecko") ? table.gecko : u.includes("coinbase") ? table.coinbase : undefined;
    if (!h) throw new Error(`unexpected ${u}`);
    const signal = init?.signal;
    return await Promise.race([
      Promise.resolve(h()),
      new Promise<Response>((_, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted")))),
    ]);
  }) as typeof fetch;
  return { f, calls };
}

describe("eth price feed", () => {
  it("parses both sources", () => {
    expect(ETH_PRICE_SOURCES.map((s) => s.name)).toEqual(["coingecko", "coinbase"]);
    expect(ETH_PRICE_SOURCES[0]!.parse({ ethereum: { usd: 3000.5 } })).toBe(3000.5);
    expect(ETH_PRICE_SOURCES[1]!.parse({ data: { amount: "3000.50" } })).toBe(3000.5);
    expect(ETH_PRICE_SOURCES[0]!.parse({})).toBeNull();
    expect(ETH_PRICE_SOURCES[1]!.parse({ data: { amount: "abc" } })).toBeNull();
  });

  it("uses CoinGecko first and falls back to Coinbase", async () => {
    let t = 1_000_000;
    const table = { gecko: () => gecko(3100), coinbase: () => coinbase("3050.25") };
    const { f, calls } = fakeFetch(table);
    const feed = createEthPriceFeed({ fetch: f, now: () => t });
    expect(await feed.refresh()).toMatchObject({ usd: 3100, source: "coingecko", at: t });
    expect(calls).toHaveLength(1);
    table.gecko = () => json({ status: { error_code: 429 } }, 429);
    t += 1;
    expect(await feed.refresh()).toMatchObject({ usd: 3050.25, source: "coinbase" });
    // Absurd values are rejected like an error.
    table.gecko = () => gecko(0.01);
    table.coinbase = () => coinbase("9999999999");
    t += 1;
    expect(await feed.refresh()).toMatchObject({ usd: 3050.25, source: "coinbase" }); // last good kept
  });

  it("never blocks: current() answers from memory and refreshes in the background", async () => {
    let t = 0;
    let n = 0;
    const { f, calls } = fakeFetch({ gecko: () => gecko(2000 + ++n) });
    const feed = createEthPriceFeed({ fetch: f, now: () => t, refreshMs: 60_000 });
    expect(feed.current()).toBeNull(); // first call starts a fetch, answers null now
    await feed.refresh(); // joins the in-flight fetch
    expect(calls).toHaveLength(1);
    expect(feed.current()?.usd).toBe(2001);
    t = 30_000;
    feed.current();
    expect(calls).toHaveLength(1); // still fresh
    t = 61_000;
    expect(feed.current()?.usd).toBe(2001); // stale-while-refreshing
    await feed.refresh();
    expect(calls).toHaveLength(2);
    expect(feed.current()?.usd).toBe(2002);
  });

  it("serves the last good price for an hour while the sources are down, then null", async () => {
    let t = 0;
    const table: Parameters<typeof fakeFetch>[0] = { gecko: () => gecko(2500), coinbase: () => coinbase("2500") };
    const { f, calls } = fakeFetch(table);
    const logs: string[] = [];
    const feed = createEthPriceFeed({ fetch: f, now: () => t, refreshMs: 60_000, retryMs: 30_000, log: (m) => logs.push(m) });
    await feed.refresh();
    table.gecko = () => {
      throw new Error("ECONNREFUSED");
    };
    table.coinbase = () => json({}, 503);
    t = 120_000;
    expect(feed.current()?.usd).toBe(2500);
    await feed.refresh();
    const after = calls.length;
    t = 130_000;
    feed.current(); // a failed attempt is not retried within retryMs
    expect(calls.length).toBe(after);
    expect(logs.some((m) => m.includes("coingecko failed"))).toBe(true);
    t = 3_600_000;
    expect(feed.current()?.usd).toBe(2500);
    t = 3_600_001;
    expect(feed.current()).toBeNull();
  });

  it("times out a hung source and moves on", async () => {
    const { f } = fakeFetch({ gecko: () => new Promise<Response>(() => {}), coinbase: () => coinbase("2800") });
    const feed = createEthPriceFeed({ fetch: f, timeoutMs: 20 });
    expect(await feed.refresh()).toMatchObject({ usd: 2800, source: "coinbase" });
  });

  it("is on by default and off with PRICE_FEED_DISABLED", () => {
    expect(readApiConfig({}).ethPriceFeed).toBe(true);
    expect(readApiConfig({}).ethPriceRefreshMs).toBe(90_000);
    expect(readApiConfig({ PRICE_FEED_DISABLED: "true" }).ethPriceFeed).toBe(false);
    expect(readApiConfig({ PRICE_FEED_DISABLED: "1" }).ethPriceFeed).toBe(false);
  });

  it("picks the chain's pool by default on Base only", () => {
    expect(readApiConfig({}).ethUsdPool).toBeUndefined();
    expect(readApiConfig({ CHAIN_ID: "8453" }).ethUsdPool).toBe("0xd0b53D9277642d899DF5C87A3966A349A798F224");
    expect(readApiConfig({ CHAIN_ID: "8453", ETH_USD_POOL: "none" }).ethUsdPool).toBeUndefined();
    expect(() => readApiConfig({ ETH_USD_POOL: "0x12" })).toThrow();
  });

  it("takes an Ethereum RPC for ENS names off Ethereum only", () => {
    expect(readApiConfig({ ETH_RPC_URL: "https://eth.example" }).ensRpcUrl).toBeUndefined();
    expect(readApiConfig({ CHAIN_ID: "8453", ETH_RPC_URL: "https://eth.example" }).ensRpcUrl).toBe("https://eth.example");
    expect(readApiConfig({ CHAIN_ID: "8453", ENS_RPC_URL: "https://ens.example", ETH_RPC_URL: "https://eth.example" }).ensRpcUrl).toBe("https://ens.example");
  });
});

describe("on-chain ETH/USD pool", () => {
  const WETH = "0x4200000000000000000000000000000000000006" as const;
  const POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224" as const;
  /** Base's WETH/USDC pool read on 2026-11-23: slot0 tick -201830, about $1,718. */
  const reader = (over: { token0?: string; observe?: () => unknown; tick?: number } = {}): PoolReader & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      async readContract({ functionName, address }) {
        calls.push(functionName);
        expect(address).toBe(POOL);
        if (functionName === "token0") return over.token0 ?? WETH;
        if (functionName === "observe") {
          if (over.observe) return over.observe();
          return [[0n, -201830n * 600n], [0n, 0n]];
        }
        if (functionName === "slot0") return [0n, over.tick ?? -201830, 0, 0, 0, 0, true];
        throw new Error(functionName);
      },
    };
  };

  it("converts ticks either way round", () => {
    expect(usdPerEthAtTick(-201830, true)).toBeCloseTo(1718.6, 0);
    // USDC as token0 (Ethereum's pool): tick 201830 is the same price.
    expect(usdPerEthAtTick(201830, false)).toBeCloseTo(1718.6, 0);
  });

  it("reads the 10-minute TWAP, rounding the mean tick down", async () => {
    const r = reader();
    const src = v3PoolEthPriceSource({ client: r, pool: POOL, weth: WETH });
    expect(await src.read()).toBeCloseTo(1718.6, 0);
    const odd = reader({ observe: () => [[0n, -1n], [0n, 0n]] });
    // -1/600 rounds to tick -1, not 0.
    expect(await v3PoolEthPriceSource({ client: odd, pool: POOL, weth: WETH }).read()).toBeCloseTo(usdPerEthAtTick(-1, true), 6);
    await src.read();
    expect(r.calls.filter((c) => c === "token0")).toHaveLength(1); // orientation read once
  });

  it("falls back to the current tick when observations are too short", async () => {
    const r = reader({ observe: () => { throw new Error("OLD"); }, tick: -201000 });
    expect(await v3PoolEthPriceSource({ client: r, pool: POOL, weth: WETH }).read()).toBeCloseTo(usdPerEthAtTick(-201000, true), 6);
  });

  it("puts the pool before the price APIs, and the APIs keep serving when the pool fails", async () => {
    expect(ethPriceSourcesFor().map((s) => s.name)).toEqual(["coingecko", "coinbase"]);
    const failing: PoolReader = { readContract: async () => { throw new Error("rpc down"); } };
    const sources = ethPriceSourcesFor({ client: failing, pool: POOL, weth: WETH });
    expect(sources.map((s) => s.name)).toEqual(["uniswap-v3-pool", "coingecko", "coinbase"]);
    const { f } = fakeFetch({ gecko: () => gecko(1700) });
    expect(await createEthPriceFeed({ fetch: f, sources }).refresh()).toMatchObject({ usd: 1700, source: "coingecko" });
    const ok = ethPriceSourcesFor({ client: reader(), pool: POOL, weth: WETH });
    const feed = createEthPriceFeed({ fetch: f, sources: ok });
    expect((await feed.refresh())?.source).toBe("uniswap-v3-pool");
  });
});
