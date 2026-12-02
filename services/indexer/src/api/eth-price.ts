/**
 * USD per ETH for the API process, from free public price APIs (CoinGecko first, Coinbase as the
 * fallback). It only orders and labels mixed USDC and ETH amounts in API answers: indexing
 * handlers never read it (they must stay deterministic), and no money moves on it.
 *
 * Requests never wait on the network: `current()` answers from memory at once and, when the value
 * is older than `refreshMs`, starts one background refresh. A failed refresh keeps the last good
 * value, which is served for up to `maxAgeMs`; after that `current()` answers null until a source
 * answers again.
 */

export interface EthPrice {
  /** USD per ETH. */
  usd: number;
  /** When the value was fetched, Unix milliseconds. */
  at: number;
  source: string;
}

export interface EthPriceFeed {
  /** The last good price no older than `maxAgeMs`, else null. Never blocks; may start a refresh. */
  current(): EthPrice | null;
  /** Fetches now (sources in order, first good answer wins); resolves to the price held afterwards. Never rejects. */
  refresh(): Promise<EthPrice | null>;
}

/** A JSON price API. */
export interface HttpEthPriceSource {
  name: string;
  url: string;
  /** USD per ETH from the parsed JSON body, or null when the body has no usable price. */
  parse(body: unknown): number | null;
}

/** A source read some other way (an on-chain pool). Resolves to USD per ETH or null; may reject. */
export interface ReadEthPriceSource {
  name: string;
  read(): Promise<number | null>;
}

export type EthPriceSource = HttpEthPriceSource | ReadEthPriceSource;

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);

/** Free, keyless endpoints (no API key, generous anonymous rate limits for one call a minute). */
export const ETH_PRICE_SOURCES: readonly HttpEthPriceSource[] = [
  {
    name: "coingecko",
    url: "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
    // { "ethereum": { "usd": 3021.4 } }
    parse: (b) => num(obj(obj(b)?.ethereum)?.usd),
  },
  {
    name: "coinbase",
    url: "https://api.coinbase.com/v2/prices/ETH-USD/spot",
    // { "data": { "amount": "3021.40", "base": "ETH", "currency": "USD" } }
    parse: (b) => num(obj(obj(b)?.data)?.amount),
  },
];

/** A price outside this range is a broken answer, not a market move. */
const SANE_MIN = 10;
const SANE_MAX = 1_000_000;

export interface EthPriceFeedOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sources?: readonly EthPriceSource[];
  /** Refresh once the held value is this old (default 90 s). */
  refreshMs?: number;
  /** Serve the last good value for at most this long (default 1 h). */
  maxAgeMs?: number;
  /** Per-request timeout (default 5 s). */
  timeoutMs?: number;
  /** After every source failed, wait this long before trying again (default 30 s). */
  retryMs?: number;
  log?: (msg: string) => void;
}

export function createEthPriceFeed(opts: EthPriceFeedOptions = {}): EthPriceFeed {
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const now = opts.now ?? Date.now;
  const sources = opts.sources ?? ETH_PRICE_SOURCES;
  const refreshMs = opts.refreshMs ?? 90_000;
  const maxAgeMs = opts.maxAgeMs ?? 3_600_000;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const retryMs = opts.retryMs ?? 30_000;
  const log = opts.log ?? (() => {});

  let held: EthPrice | null = null;
  let inflight: Promise<EthPrice | null> | null = null;
  let lastAttempt = -Infinity;

  async function fromSource(s: EthPriceSource): Promise<number> {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    try {
      let usd: number | null;
      if ("read" in s) usd = await Promise.race([s.read(), timeout]);
      else {
        const r = await Promise.race([f(s.url, { headers: { accept: "application/json" }, signal: ac.signal }), timeout]);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        usd = s.parse(await r.json());
      }
      if (usd === null || !Number.isFinite(usd) || usd < SANE_MIN || usd > SANE_MAX) throw new Error(`unusable price ${usd}`);
      return usd;
    } finally {
      clearTimeout(timer);
    }
  }

  async function load(): Promise<EthPrice | null> {
    for (const s of sources) {
      try {
        const usd = await fromSource(s);
        held = { usd, at: now(), source: s.name };
        return held;
      } catch (e) {
        log(`eth price: ${s.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return fresh();
  }

  const fresh = () => (held && now() - held.at <= maxAgeMs ? held : null);

  function refresh(): Promise<EthPrice | null> {
    if (!inflight) {
      lastAttempt = now();
      inflight = load()
        .catch(() => fresh())
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  return {
    current() {
      const t = now();
      const due = !held || t - held.at >= refreshMs;
      // A failed attempt is not repeated for `retryMs`, so an outage costs one call per window, not one per request.
      if (due && !inflight && t - lastAttempt >= Math.min(retryMs, refreshMs)) void refresh();
      return fresh();
    },
    refresh,
  };
}

/** The reads a pool price needs (a viem public client). */
export interface PoolReader {
  readContract(args: { address: `0x${string}`; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
}

const V3_POOL_ABI = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  {
    type: "function",
    name: "observe",
    stateMutability: "view",
    inputs: [{ name: "secondsAgos", type: "uint32[]" }],
    outputs: [
      { name: "tickCumulatives", type: "int56[]" },
      { name: "secondsPerLiquidityCumulativeX128s", type: "uint160[]" },
    ],
  },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
] as const;

/** USD per ETH at `tick` of a WETH/USDC pool (1.0001^tick is token1 per token0 in base units). */
export function usdPerEthAtTick(tick: number, wethIsToken0: boolean, wethDecimals = 18, usdcDecimals = 6): number {
  const raw = Math.pow(1.0001, tick);
  return wethIsToken0 ? raw * 10 ** (wethDecimals - usdcDecimals) : 10 ** (wethDecimals - usdcDecimals) / raw;
}

/**
 * ETH/USD from a Uniswap v3 WETH/USDC pool on the indexed chain: the mean tick over the last
 * `seconds` (a TWAP, so one block's swap cannot move it), or the current tick when the pool's
 * observations do not reach that far back.
 */
export function v3PoolEthPriceSource(opts: { client: PoolReader; pool: `0x${string}`; weth: `0x${string}`; seconds?: number; name?: string }): ReadEthPriceSource {
  const seconds = opts.seconds ?? 600;
  let wethIsToken0: boolean | undefined;
  const read = (functionName: string, args?: readonly unknown[]) =>
    opts.client.readContract({ address: opts.pool, abi: V3_POOL_ABI, functionName, ...(args ? { args } : {}) });
  return {
    name: opts.name ?? "uniswap-v3-pool",
    async read() {
      if (wethIsToken0 === undefined) {
        const t0 = (await read("token0")) as string;
        wethIsToken0 = t0.toLowerCase() === opts.weth.toLowerCase();
      }
      let tick: number;
      try {
        const [cum] = (await read("observe", [[seconds, 0]])) as readonly [readonly bigint[], readonly bigint[]];
        const d = cum[1]! - cum[0]!;
        let mean = d / BigInt(seconds);
        if (d < 0n && d % BigInt(seconds) !== 0n) mean -= 1n; // round toward negative infinity, as OracleLibrary
        tick = Number(mean);
      } catch {
        const slot0 = (await read("slot0")) as readonly [bigint, number];
        tick = Number(slot0[1]);
      }
      return usdPerEthAtTick(tick, wethIsToken0);
    },
  };
}

/**
 * Sources in order: the chain's pool first when given (Base), then the public price APIs
 * (CoinGecko, Coinbase), which is all Ethereum uses.
 */
export function ethPriceSourcesFor(pool?: { client: PoolReader; pool: `0x${string}`; weth: `0x${string}` }): readonly EthPriceSource[] {
  if (!pool) return ETH_PRICE_SOURCES;
  return [v3PoolEthPriceSource(pool), ...ETH_PRICE_SOURCES];
}
