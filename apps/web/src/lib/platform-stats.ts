import type { Stats } from "./indexer";

/** What the hero shows, read from `/api/stats` (bigints arrive as strings). */
export interface PlatformTotals {
  /**
   * Dollars raised for causes: weekly pools credited plus live-donation cause share, USDC tokens at
   * $1 and ETH tokens at the WETH price. Null when that cannot be priced: ETH was raised and no price
   * is known, or the indexer predates the per-asset split (its sums mix USDC units and wei).
   */
  raisedUsd: number | null;
  tokens: number;
  donations: number;
  causes: number;
}

function big(v: unknown): bigint {
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return BigInt(v);
  return 0n;
}

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Base units to a float without losing the whole part to Number's 53 bits. */
function units(amount: bigint, decimals: number): number {
  const d = 10n ** BigInt(decimals);
  return Number(amount / d) + Number(amount % d) / Number(d);
}

/**
 * USD per ETH from the indexer's own price feed (`/api/stats` `ethUsd`, CoinGecko with a Coinbase
 * fallback), or null when the indexer has none or predates it. A fallback for when the pools'
 * WETH price has not loaded; the pool price stays primary.
 */
export function serverEthUsd(stats: Stats | undefined | null): number | null {
  const v = stats && typeof stats === "object" ? stats.ethUsd : undefined;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Null when the response is missing or is not a stats object. `ethUsd` prices ETH-donation tokens;
 * when it is null the indexer's `ethUsd` is used instead.
 */
export function platformTotals(stats: Stats | undefined | null, poolEthUsd: number | null = null): PlatformTotals | null {
  if (!stats || typeof stats !== "object" || !("tokens" in stats)) return null;
  const ethUsd = poolEthUsd ?? serverEthUsd(stats);
  const eth = isRecord(stats.eth) ? stats.eth : null;
  const usdc = units(big(stats.causeFees) + big(stats.liveCauseShare), 6);
  const wei = eth ? big(eth.causeFees) + big(eth.liveCauseShare) : 0n;
  const raisedUsd = !eth ? null : wei === 0n ? usdc : ethUsd !== null && Number.isFinite(ethUsd) ? usdc + units(wei, 18) * ethUsd : null;
  return {
    raisedUsd,
    tokens: count(stats.tokens),
    donations: count(stats.donations) + count(stats.liveDonations),
    causes: count(stats.causes),
  };
}
