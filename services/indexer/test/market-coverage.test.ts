import { describe, expect, it } from "vitest";
import { holder, holderDay, holderStat, token, tokenFocus, tokenMarket, tokenProfile, trade, tradeHour, tradeStat } from "ponder:schema";
import { type Hex, encodeAbiParameters, encodeEventTopics } from "viem";
import { type DiscoverSource, joinDiscover } from "../src/api/discover";
import { onTokenTransfer } from "../src/handlers/market";
import { onTokenCreated } from "../src/handlers/token";
import { POOL_MANAGER, PoolManagerInitializeAbi, PoolManagerSwapAbi } from "../src/pool-manager";
import { readFileSync } from "node:fs";
import { createFakeContext } from "./fakeDb";

/**
 * Regressions for market data that stayed empty on mainnet: buys (transfers out of the
 * PoolManager) were never indexed, and an untraded pool had no price at all.
 */

const TOKEN = "0x00000000000000000000000000000000000000a1" as Hex; // sorts below QUOTE
const QUOTE = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as Hex;
const POOL = `0x${"11".repeat(32)}` as Hex;
const OTHER_POOL = `0x${"22".repeat(32)}` as Hex;
const ROUTER = "0x00000000000000000000000000000000000000f1" as Hex;
const ALICE = "0x00000000000000000000000000000000000000b1" as Hex;
const CREATOR = "0x00000000000000000000000000000000000000c1" as Hex;
const E18 = 10n ** 18n;
const Q96 = 2n ** 96n;

const pks = () =>
  new Map<object, string[]>([
    [token, ["address"]],
    [tokenProfile, ["token"]],
    [tokenFocus, ["token"]],
    [holder, ["token", "account"]],
    [holderStat, ["token"]],
    [holderDay, ["token", "day"]],
    [tokenMarket, ["token"]],
    [trade, ["id"]],
    [tradeHour, ["token", "hour"]],
    [tradeStat, ["token"]],
  ]);

const swapLog = (pool: Hex, amount0: bigint, amount1: bigint, logIndex: number) => ({
  address: POOL_MANAGER,
  logIndex,
  topics: encodeEventTopics({ abi: PoolManagerSwapAbi, eventName: "Swap", args: { id: pool, sender: ROUTER } }) as Hex[],
  data: encodeAbiParameters(
    [{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }],
    [amount0, amount1, Q96, 10n ** 20n, -100, 0],
  ),
});

const initLog = (pool: Hex, sqrtPriceX96: bigint) => ({
  address: POOL_MANAGER,
  logIndex: 1,
  topics: encodeEventTopics({
    abi: PoolManagerInitializeAbi,
    eventName: "Initialize",
    args: { id: pool, currency0: TOKEN, currency1: QUOTE },
  }) as Hex[],
  data: encodeAbiParameters(
    [{ type: "uint24" }, { type: "int24" }, { type: "address" }, { type: "uint160" }, { type: "int24" }],
    [0x800000, 200, ROUTER, sqrtPriceX96, -200_000],
  ),
});

describe("ponder config", () => {
  it("never gives one source two filters on the same event (Ponder keeps only the last)", () => {
    const text = readFileSync(new URL("../ponder.config.ts", import.meta.url), "utf8");
    for (const [, block] of text.matchAll(/filter:\s*\[([\s\S]*?)\]\s*,/g)) {
      const events = [...block!.matchAll(/event:\s*"(\w+)"/g)].map((m) => m[1]);
      expect(new Set(events).size).toBe(events.length);
    }
    expect(text).not.toMatch(/VaradaTokenPool/);
  });
});

describe("trades from token transfers", () => {
  it("records a buy: the token moving out of the PoolManager", async () => {
    const h = createFakeContext(pks(), async ({ functionName }) => {
      if (functionName === "quoteAssetOf") return QUOTE;
      throw new Error("unexpected");
    });
    (h.client as unknown as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => ({
      logs: [swapLog(POOL, 10n * E18, -1n * E18, 2), swapLog(OTHER_POOL, 1n, -1n, 3)],
    });
    await h.context.db.insert(token).values({ address: TOKEN, pool: POOL, creator: CREATOR } as never);
    await onTokenTransfer({
      event: {
        args: { from: POOL_MANAGER, to: ALICE, value: 10n * E18 },
        block: { number: 7n, timestamp: 1_000n },
        transaction: { hash: `0x${"09".repeat(32)}`, from: ALICE },
        log: { address: TOKEN },
      },
      context: h.context,
    } as never);
    expect(h.rows(trade)).toEqual([expect.objectContaining({ side: "buy", tokenAmount: 10n * E18, quoteAmount: E18, trader: ALICE })]);
    expect(h.rows(tradeStat)[0]).toMatchObject({ trades: 1, buys: 1, sells: 0 });
    // The balance side still runs.
    expect(h.rows(holder).find((r) => r.account === ALICE)?.balance).toBe(10n * E18);
  });

  it("reads no receipt for a transfer between holders", async () => {
    const h = createFakeContext(pks());
    let reads = 0;
    (h.client as unknown as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => {
      reads++;
      return { logs: [] };
    };
    await h.context.db.insert(token).values({ address: TOKEN, pool: POOL, creator: CREATOR } as never);
    await onTokenTransfer({
      event: { args: { from: ALICE, to: CREATOR, value: 1n }, block: { number: 7n, timestamp: 1_000n }, transaction: { hash: `0x${"0a".repeat(32)}`, from: ALICE }, log: { address: TOKEN } },
      context: h.context,
    } as never);
    expect(reads).toBe(0);
  });
});

describe("launch price", () => {
  const launch = { token: TOKEN, creator: CREATOR, pool: POOL, hook: ROUTER, lpTokenId: 7n, feeBps: 300, metadataURI: "" };
  const created = (h: ReturnType<typeof createFakeContext>) =>
    onTokenCreated({
      event: { args: launch, block: { number: 1n, timestamp: 100n }, transaction: { hash: `0x${"ab".repeat(32)}` }, id: "c1", log: { address: ROUTER } },
      context: h.context,
    } as never);
  const reads = async ({ functionName }: { functionName: string }) => {
    if (functionName === "quoteAssetOf") return QUOTE;
    throw new Error("execution reverted");
  };

  it("stores the pool's Initialize sqrt price from the launch receipt", async () => {
    const h = createFakeContext(pks(), reads);
    (h.client as unknown as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => ({
      logs: [initLog(OTHER_POOL, 5n), initLog(POOL, Q96 / 1000n)],
    });
    await created(h);
    expect(h.rows(tokenMarket)[0]).toMatchObject({ quote: QUOTE, tokenIsCurrency0: true, launchSqrtPriceX96: Q96 / 1000n });
  });

  it("keeps the market row without a launch price when the receipt cannot be read", async () => {
    const h = createFakeContext(pks(), reads);
    await created(h);
    expect(h.rows(tokenMarket)[0]).toMatchObject({ quote: QUOTE, launchSqrtPriceX96: null });
  });

  it("prices an untraded token from its launch price in Discover; a trade takes over", () => {
    const tok = { address: TOKEN, creator: CREATOR, pool: POOL, hook: ROUTER, lpTokenId: 1n, feeBps: 300, donationAsset: 0, metadataUri: "", createdAt: 1n, createdBlock: 1n, txHash: POOL, name: "A", symbol: "A", label: null, labelhash: null, controller: null, editor: null, logoRef: null, suppressed: false, registeredAt: null, categoryMask: null, regionMask: null };
    // An assertion, not an annotation: the source grows fields other changes add.
    const src = (stats: DiscoverSource["stats"], launchSqrtPriceX96: bigint | null) =>
      ({
      tokens: [tok],
      fees: [],
      markets: [{ token: TOKEN, quote: QUOTE, tokenIsCurrency0: true, launchSqrtPriceX96 }],
      quoteDecimals: [{ asset: QUOTE, decimals: 18 }],
      stats,
      hours: [],
      flows: [],
      holders: [],
      live: [],
      liveSchedules: [],
      liveCredits: [],
    }) as DiscoverSource;
    expect(joinDiscover(src([], Q96 * 2n), 10n)[0]!.market.price).toBeCloseTo(4);
    expect(joinDiscover(src([], null), 10n)[0]!.market.price).toBeNull();
    const traded = [{ token: TOKEN, trades: 1, lastSqrtPriceX96: Q96, lastTick: 0, lastTradeAt: 5n }];
    expect(joinDiscover(src(traded, Q96 * 2n), 10n)[0]!.market.price).toBe(1);
  });
});
