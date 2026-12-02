import { getAddress, isAddress, type Address } from "viem";
import { BASE_EXTERNAL_ADDRESSES, EXTERNAL_ADDRESSES, ONDO_TOKENS, ondoSymbolOf, type OndoTokenKind } from "@varada/sdk";
import type { QuoteAsset, QuoteAssetKind } from "@varada/ui/components/varada/quote-asset";
import type { ImageSource } from "@varada/ui/components/varada/shared";
import { ondoName } from "./ondo-names";
import type { QuoteAssetRow } from "./indexer";

/**
 * What the app knows about a quote asset: the library's {@link QuoteAsset} plus the on-chain
 * address and decimals the factory needs. Rows come from the quote registry's allowlist (the
 * indexer's `/quote-assets`); names, kinds and logos come from the SDK's Ondo list and the bundle.
 */
export interface AppQuoteAsset extends QuoteAsset {
  address: Address;
  decimals: number;
}

/** Ondo's own groupings, as library kinds. Currencies and portfolios are "tokenized assets". */
const ONDO_KIND: Record<OndoTokenKind, QuoteAssetKind> = { Stock: "stock", ETF: "etf", Currency: "rwa", Portfolio: "rwa" };

/**
 * Names for crypto quote assets. The registry decides which assets are launchable (any ERC-20 with
 * a route to USDC, whatever its `Kind` label); this table only names the ones the app knows. The
 * symbol doubles as the logo key under `public/assets/tokens`. An address not listed here still
 * appears, by its short address, so adding an asset on-chain never needs a web release.
 */
const CRYPTO: ReadonlyMap<string, { symbol: string; name: string }> = new Map(
  (
    [
      [EXTERNAL_ADDRESSES.weth, "WETH", "Wrapped Ether"],
      [EXTERNAL_ADDRESSES.usdc, "USDC", "USD Coin"],
      ["0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", "WBTC", "Wrapped Bitcoin"],
      ["0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", "cbBTC", "Coinbase Wrapped BTC"],
      ["0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", "wstETH", "Wrapped stETH"],
      ["0x514910771AF9Ca656af840dff83E8264EcF986CA", "LINK", "Chainlink"],
      ["0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", "UNI", "Uniswap"],
      ["0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", "AAVE", "Aave"],
      ["0x6B175474E89094C44Da98b954EedeAC495271d0F", "DAI", "Dai"],
      ["0xdAC17F958D2ee523a2206206994597C13D831ec7", "USDT", "Tether USD"],
      // Base (contracts/script/config/base-routes.json). cbBTC has the same address on both chains.
      [BASE_EXTERNAL_ADDRESSES.weth, "WETH", "Wrapped Ether"],
      [BASE_EXTERNAL_ADDRESSES.usdc, "USDC", "USD Coin"],
    ] as const
  ).map(([address, symbol, name]) => [address.toLowerCase(), { symbol, name }] as const),
);

/**
 * Coinbase tokenized stocks on Base (8 decimals, B20 native tokens), from the Base quote survey
 * (contracts/script/config/base-routes.json): the four with routable depth first, then the others
 * the survey names, so a later registry addition is still named. `ondo` is the matching Ondo
 * symbol, whose logo the stocks pack already has.
 */
const COINBASE_STOCKS: ReadonlyMap<string, { symbol: string; name: string; ondo: string }> = new Map(
  (
    [
      ["0xb20000000000000000000078ee7ce2fE4908108C", "NVDAc", "NVIDIA", "NVDAon"],
      ["0xb200000000000000000000C2e324d24d7eEcd1fb", "AAPLc", "Apple", "AAPLon"],
      ["0xb2000000000000000000004884b426556b92883d", "MSTRc", "Strategy", "MSTRon"],
      ["0xb2000000000000000000002D0BA3164cc74f58B7", "GOOGLc", "Alphabet", "GOOGLon"],
      ["0xb2000000000000000000001e800a7f5189430cD0", "TSLAc", "Tesla", "TSLAon"],
      ["0xb200000000000000000000d9192b6B456483C2E8", "AMZNc", "Amazon", "AMZNon"],
      ["0xb2000000000000000000008bC8786B856E61707C", "METAc", "Meta", "METAon"],
      ["0xB200000000000000000000Ab99cFa739E253872B", "MSFTc", "Microsoft", "MSFTon"],
    ] as const
  ).map(([address, symbol, name, ondo]) => [address.toLowerCase(), { symbol, name: `${name} (Coinbase tokenized stock)`, ondo }] as const),
);

/** A Coinbase tokenized stock on Base, by address. */
export function coinbaseStockOf(address: string): { symbol: string; name: string; ondo: string } | undefined {
  return COINBASE_STOCKS.get(address.toLowerCase());
}

/** The symbol whose logo stands for a quote asset (a Coinbase stock borrows its Ondo twin's). */
export function logoSymbolOf(address: string, symbol: string): string {
  return coinbaseStockOf(address)?.ondo ?? symbol;
}

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Symbol, name and kind of a quote asset by address; an unknown address shows as a crypto token by its short address. */
export function describeQuoteAsset(address: string): Pick<QuoteAsset, "symbol" | "name" | "kind"> {
  const crypto = CRYPTO.get(address.toLowerCase());
  if (crypto) return { ...crypto, kind: "crypto" };
  const cb = coinbaseStockOf(address);
  if (cb) return { symbol: cb.symbol, name: cb.name, kind: "stock" };
  const ondo = ondoSymbolOf(address);
  if (ondo) return { symbol: ondo, name: ondoName(ondo), kind: ONDO_KIND[ONDO_TOKENS[ondo].kind] };
  const short = shortAddress(address);
  return { symbol: short, name: short, kind: "crypto" };
}

/** True for the registry's Ondo kind (1) or an address in the SDK's Ondo list. */
export function isOndoQuote(address: string, kind?: number): boolean {
  return kind === 1 || ondoSymbolOf(address) !== undefined;
}

/**
 * Quote assets for the launch Pair step and Discover's filters from the registry's active rows.
 * Every row is allowlisted, so each is launchable; `logo` resolves a symbol to a bundled or pack image.
 */
export function quoteAssetsFromRows(rows: readonly QuoteAssetRow[], logo: (symbol: string) => ImageSource | undefined): AppQuoteAsset[] {
  const seen = new Set<string>();
  const out: AppQuoteAsset[] = [];
  for (const r of rows) {
    if (!r.active || !isAddress(r.asset, { strict: false })) continue;
    const address = getAddress(r.asset.toLowerCase());
    if (seen.has(address)) continue;
    seen.add(address);
    const d = describeQuoteAsset(address);
    out.push({
      ...d,
      address,
      decimals: r.decimals ?? 18,
      logo: logo(logoSymbolOf(address, d.symbol)),
      launchable: { ok: true },
    });
  }
  return out;
}

/** The asset with this address, if it is in the list. */
export function findQuote<T extends { address: string }>(assets: readonly T[], address: string): T | undefined {
  return assets.find((a) => a.address.toLowerCase() === address.toLowerCase());
}
