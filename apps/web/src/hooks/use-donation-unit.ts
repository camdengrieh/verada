"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { donationAssetOrDefault, type DonationAsset } from "@varada/sdk";
import { useDeps } from "@/components/providers";
import { serverEthUsd } from "@/lib/platform-stats";
import { USDC_UNIT, type DonationUnit } from "@/lib/token-data";
import { useQuoteUsd } from "./use-usd-quotes";
import { appExternal } from "@/lib/app-chain";

export interface DonationUnitInfo {
  asset: DonationAsset;
  /**
   * How to turn base units into dollars. ETH uses the pools' WETH price, else the indexer's feed
   * (`/api/stats` `ethUsd`); 0 while neither is known, see `priced`.
   */
  unit: DonationUnit;
  /** False only for ETH while no price is known: dollar figures are then not meaningful. */
  priced: boolean;
  /** "USDC" or "ETH". */
  symbol: string;
  /** USD per ETH, when known. */
  ethUsd: number | null;
}

/** The unit of a token's money amounts (fees, credits, donations): its donation asset, priced in USD. */
export function useDonationUnit(asset: DonationAsset | string | undefined | null): DonationUnitInfo {
  const a = donationAssetOrDefault(asset);
  // Always asked (hooks cannot be conditional); the quote layer serves WETH from the shared base set.
  const { quote } = useQuoteUsd(appExternal().weth);
  const poolEthUsd = quote?.priceUsd ?? null;
  // Fallback only: asked for ETH tokens while the pool price is missing, sharing the hero's `["stats"]` query.
  const deps = useDeps();
  const stats = useQuery({
    queryKey: ["stats"],
    queryFn: () => deps.indexer.stats(),
    enabled: a === "eth" && poolEthUsd === null,
    retry: false,
    staleTime: 15_000,
  });
  const ethUsd = poolEthUsd ?? serverEthUsd(stats.data);
  return useMemo(() => {
    if (a === "usdc") return { asset: a, unit: USDC_UNIT, priced: true, symbol: "USDC", ethUsd };
    return { asset: a, unit: { decimals: 18, usd: ethUsd ?? 0 }, priced: ethUsd !== null, symbol: "ETH", ethUsd };
  }, [a, ethUsd]);
}
