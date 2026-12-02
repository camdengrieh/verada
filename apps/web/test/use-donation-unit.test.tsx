import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pool = vi.hoisted(() => ({ value: null as number | null }));
vi.mock("@/hooks/use-usd-quotes", () => ({ useQuoteUsd: () => ({ quote: pool.value === null ? undefined : { priceUsd: pool.value } }) }));
const stats = vi.hoisted(() => vi.fn());
vi.mock("@/components/providers", () => ({ useDeps: () => ({ indexer: { stats } }) }));

import { useDonationUnit } from "@/hooks/use-donation-unit";

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

beforeEach(() => {
  pool.value = null;
  stats.mockReset();
  stats.mockResolvedValue({ tokens: 1, ethUsd: 2000, ethUsdAt: 1_800_000_000 });
});

describe("useDonationUnit", () => {
  it("prices ETH at the pools' WETH price and never asks the indexer then", () => {
    pool.value = 3000;
    const { result } = renderHook(() => useDonationUnit("eth"), { wrapper });
    expect(result.current).toMatchObject({ priced: true, ethUsd: 3000, unit: { decimals: 18, usd: 3000 } });
    expect(stats).not.toHaveBeenCalled();
  });
  it("falls back to the indexer's ETH price while the pool price is missing", async () => {
    const { result } = renderHook(() => useDonationUnit("eth"), { wrapper });
    expect(result.current.priced).toBe(false);
    await waitFor(() => expect(result.current).toMatchObject({ priced: true, ethUsd: 2000, unit: { usd: 2000 } }));
  });
  it("stays unpriced when the indexer has no price either", async () => {
    stats.mockResolvedValue({ tokens: 1, ethUsd: null });
    const { result } = renderHook(() => useDonationUnit("eth"), { wrapper });
    await waitFor(() => expect(stats).toHaveBeenCalled());
    expect(result.current).toMatchObject({ priced: false, ethUsd: null });
  });
  it("never asks for USDC tokens", () => {
    const { result } = renderHook(() => useDonationUnit("usdc"), { wrapper });
    expect(result.current).toMatchObject({ priced: true, symbol: "USDC" });
    expect(stats).not.toHaveBeenCalled();
  });
});
