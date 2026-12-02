// @vitest-environment node
/**
 * Base quote markets against a local anvil fork of Base: the deployed QuoteRegistry's six assets
 * (WETH, cbBTC and four Coinbase tokenized stocks) are named, and their fee routes, which mix v3
 * hops (tick spacing 0) and v4 hops, are priced from the pools themselves. Read-only.
 *   anvil --fork-url https://mainnet.base.org --port 8546 &
 *   BASE_FORK_RPC_URL=http://127.0.0.1:8546 pnpm --filter @varada/web exec vitest run test/fork/base-quotes.fork.test.ts
 */
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { base } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDeployment } from "@varada/sdk";
import { quoteRegistryAbi } from "@varada/sdk/abis";
import { setAppChainId } from "@/lib/app-chain";
import { quoteAssetsFromRows } from "@/lib/quote-assets";
import { readQuoteMarkets, withQuoteMarkets } from "@/lib/quote-markets";

const RPC = process.env.BASE_FORK_RPC_URL;
const d = getDeployment(8453);

describe.skipIf(!RPC)("Base quote markets on a fork", () => {
  const client = createPublicClient({ chain: base, transport: http(RPC, { timeout: 60_000 }) }) as PublicClient;
  beforeAll(() => setAppChainId(8453, "noir"));
  afterAll(() => setAppChainId(1));

  it("names and prices every registry asset along its v3/v4 route to Base USDC", async () => {
    const count = Number(await client.readContract({ address: d.quoteRegistry, abi: quoteRegistryAbi, functionName: "quoteAssetCount" }));
    const addrs = await Promise.all(
      Array.from({ length: count }, (_, i) => client.readContract({ address: d.quoteRegistry, abi: quoteRegistryAbi, functionName: "quoteAssetAt", args: [BigInt(i)] }) as Promise<Address>),
    );
    const infos = await Promise.all(
      addrs.map((a) => client.readContract({ address: d.quoteRegistry, abi: quoteRegistryAbi, functionName: "getQuoteAsset", args: [a] }) as Promise<{ decimals: number; kind: number; active: boolean }>),
    );
    const rows = addrs.map((a, i) => ({ asset: a, kind: Number(infos[i]!.kind), active: infos[i]!.active, decimals: Number(infos[i]!.decimals) }));
    const assets = quoteAssetsFromRows(rows, () => undefined);
    expect(assets.map((a) => a.symbol)).toEqual(["WETH", "cbBTC", "NVDAc", "AAPLc", "MSTRc", "GOOGLc"]);
    expect(assets.filter((a) => a.kind === "stock").map((a) => a.decimals)).toEqual([8, 8, 8, 8]);

    const markets = await readQuoteMarkets(client, { factoryAddress: d.factory }, assets);
    const priced = withQuoteMarkets(assets, markets);
    for (const a of priced) {
      expect(a.route?.at(-1), a.symbol).toBe("USDC");
      expect(a.price, a.symbol).toBeGreaterThan(0);
      expect(a.routeDepthUsd, a.symbol).toBeGreaterThan(0);
    }
    const by = new Map(priced.map((a) => [a.symbol, a]));
    expect(by.get("WETH")!.price).toBeGreaterThan(500);
    expect(by.get("WETH")!.price).toBeLessThan(50_000);
    expect(by.get("cbBTC")!.price).toBeGreaterThan(10_000);
    expect(by.get("NVDAc")!.route).toEqual(["NVDAc", "WETH", "USDC"]);
    expect(by.get("MSTRc")!.route).toEqual(["MSTRc", "cbBTC", "USDC"]);
    console.info(priced.map((a) => `${a.symbol} $${a.price!.toFixed(2)} via ${a.route!.join(">")} depth $${Math.round(a.routeDepthUsd!)}`).join("; "));
  }, 120_000);
});
