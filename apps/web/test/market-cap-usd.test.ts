import { describe, expect, it } from "vitest";
import { metricList } from "@/components/token/market-section";

/** Market cap on the token page is always in dollars: a dash (null) when the quote has no USD price. */
describe("token page market cap", () => {
  const figures = {
    stats: { price: 2e-6, change24h: null, changeSince: "24h", volume24h: 0, volumePrior24h: 0, trades24h: 0 },
    supply: 1e11,
    marketCap: 200_000,
  } as never;
  const weth = { address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", usd: false } as never;
  const mcap = (usd: object | null) => metricList({ quote: weth, figures, summary: null, feeTotals: null, usd: usd as never }).find((m) => m.key === "mcap")!;

  it("is the quote-asset cap times the quote's USD price", () => {
    const m = mcap({ address: "0xc02a", priceUsd: 3_000, depthUsd: 1e9, confidence: "high", source: null, route: [] });
    expect(m).toMatchObject({ label: "Market cap", value: 600_000_000, approx: false });
    expect(m.format).toMatchObject({ style: "currency", currency: "USD" });
  });

  it("is unknown, not a WETH figure, without a USD price", () => {
    const m = mcap(null);
    expect(m.label).toBe("Market cap");
    expect(m.value).toBeNull();
  });
});
