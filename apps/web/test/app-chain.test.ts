// The app chain is config-driven: Ethereum (and its 31337 fork) unchanged, Base with its own
// addresses, explorer, RPCs, swap environment and the Noir scheme from its deployment record.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";
import { BASE_EXTERNAL_ADDRESSES, EXTERNAL_ADDRESSES, getDeployment, swapEnvironmentOf } from "@varada/sdk";
import {
  appChain,
  appChainOf,
  appExternal,
  appVotingScheme,
  BASE_PUBLIC_RPC_URLS,
  ETHEREUM_PUBLIC_RPC_URLS,
  explorerAddressUrl,
  explorerTxUrl,
  routingFor,
  setAppChainId,
  votingSchemeFor,
} from "@/lib/app-chain";
import { DEFAULT_PRIVATE_RPC_URLS, envDefaults, mergeRuntimeConfig, zamaRelayerUrlFor } from "@/lib/config";
import { PrivateRpc } from "@/lib/private-rpc";
import { privacyRoutesFor, PRIVACY_ROUTES } from "@/lib/privacy-routes";
import { describeQuoteAsset } from "@/lib/quote-assets";
import { quoteInfo } from "@/lib/quote-info";
import { isStableAddress } from "@/lib/usd-pricing";
import { usdcAddress } from "@/lib/vault";
import { createWagmiConfig } from "@/lib/wagmi";
import { txUrl } from "@/lib/explorer";
import { addressUrl } from "@/lib/org-donate";

const HASH = `0x${"ab".repeat(32)}`;

afterEach(() => {
  setAppChainId(1);
  vi.unstubAllEnvs();
});

describe("app chain", () => {
  it("keeps Ethereum and its local fork as they were", () => {
    expect(appChainOf(1)).toMatchObject({ id: 1, baseId: 1, name: "Ethereum mainnet", explorer: "https://etherscan.io", minBlockTimeSec: 12 });
    expect(appChainOf(1).external).toBe(EXTERNAL_ADDRESSES);
    expect(appChainOf(31337)).toMatchObject({ id: 31337, baseId: 1 });
    expect(appChainOf(31337).explorer).toBeUndefined();
    expect(appChainOf(31337).chain.id).toBe(31337);
    expect(routingFor(1)).toEqual({});
    expect(routingFor(31337)).toEqual({});
    expect(votingSchemeFor(1)).toBe("zama");
    expect(votingSchemeFor(31337)).toBe("zama");
    expect(txUrl(1, HASH)).toBe(`https://etherscan.io/tx/${HASH}`);
    expect(txUrl(31337, HASH)).toBeUndefined();
    expect(ETHEREUM_PUBLIC_RPC_URLS).toEqual(DEFAULT_PRIVATE_RPC_URLS);
  });

  it("describes Base: chain, Basescan, 2 s blocks, Base contracts and the Noir scheme of its record", () => {
    const b = appChainOf(8453);
    expect(b).toMatchObject({ id: 8453, baseId: 8453, name: "Base", explorer: "https://basescan.org", minBlockTimeSec: 2 });
    expect(b.chain.id).toBe(8453);
    expect(b.external).toBe(BASE_EXTERNAL_ADDRESSES);
    expect(getDeployment(8453).votingSchemeKind).toBe("noir");
    expect(votingSchemeFor(8453)).toBe("noir");
    expect(votingSchemeFor(8453, "zama")).toBe("zama");
    expect(explorerTxUrl(8453, HASH)).toBe(`https://basescan.org/tx/${HASH}`);
    expect(explorerAddressUrl(8453, BASE_EXTERNAL_ADDRESSES.usdc)).toBe(`https://basescan.org/address/${BASE_EXTERNAL_ADDRESSES.usdc}`);
    expect(addressUrl(8453, BASE_EXTERNAL_ADDRESSES.usdc)).toContain("basescan.org/address/");
    expect(addressUrl(1, EXTERNAL_ADDRESSES.usdc)).toContain("etherscan.io/address/");
    const r = routingFor(8453);
    expect(r.env).toEqual(swapEnvironmentOf(8453));
    expect(r.hubs!.map((h) => h.symbol)).toEqual(["ETH", "WETH", "USDC", "cbBTC"]);
    expect(r.hubs!.find((h) => h.symbol === "USDC")!.address).toBe(BASE_EXTERNAL_ADDRESSES.usdc);
    expect(usdcAddress(8453)).toBe(BASE_EXTERNAL_ADDRESSES.usdc);
  });

  it("pins wagmi to the one app chain", () => {
    const rpc = new PrivateRpc({ network: "nym", rpcUrls: ["https://mainnet.base.org"] });
    expect(createWagmiConfig(rpc, 8453).chains.map((c) => c.id)).toEqual([8453]);
    expect(createWagmiConfig(rpc, 1).chains.map((c) => c.id)).toEqual([1]);
    expect(createWagmiConfig(rpc, 31337).chains.map((c) => c.id)).toEqual([31337]);
  });

  it("switches the module-level lookups (USDC, WETH, quote names) with the loaded config", () => {
    setAppChainId(8453, "noir");
    expect(appChain().id).toBe(8453);
    expect(appExternal().weth).toBe(BASE_EXTERNAL_ADDRESSES.weth);
    expect(appVotingScheme()).toBe("noir");
    expect(quoteInfo(BASE_EXTERNAL_ADDRESSES.usdc)).toMatchObject({ symbol: "USDC", usd: true });
    expect(quoteInfo(BASE_EXTERNAL_ADDRESSES.weth)).toMatchObject({ symbol: "WETH", usd: false });
    expect(isStableAddress(BASE_EXTERNAL_ADDRESSES.usdc)).toBe(true);
    expect(describeQuoteAsset("0xb20000000000000000000078ee7ce2fE4908108C")).toEqual({ symbol: "NVDAc", name: "NVIDIA (Coinbase tokenized stock)", kind: "stock" });
    expect(quoteInfo("0xb20000000000000000000078ee7ce2fE4908108C")).toMatchObject({ symbol: "NVDAc", kind: "stock", ondo: true });
    setAppChainId(1);
    expect(appExternal().weth).toBe(EXTERNAL_ADDRESSES.weth);
    expect(appVotingScheme()).toBe("zama");
    expect(quoteInfo(EXTERNAL_ADDRESSES.usdc)).toMatchObject({ symbol: "USDC", usd: true });
    expect(quoteInfo(BASE_EXTERNAL_ADDRESSES.weth)?.symbol).not.toBe("WETH");
  });
});

describe("config on Base", () => {
  it("builds for Base from NEXT_PUBLIC_CHAIN_ID: Base RPCs, Noir ballots, no Zama relayer", () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "8453");
    vi.stubEnv("NEXT_PUBLIC_PUBLISHER_URL", "https://publisher.example");
    const d = envDefaults();
    expect(d.chainId).toBe(8453);
    expect(d.votingScheme).toBe("noir");
    expect(d.noirBallotProof).toBe(true);
    expect(d.privateRpc).toMatchObject({ network: "nym", chainId: 8453, rpcUrls: [...BASE_PUBLIC_RPC_URLS] });
    expect(zamaRelayerUrlFor(d)).toBeUndefined();
  });

  it("puts a configured Base rpcUrl ahead of the Base public list", () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "8453");
    vi.stubEnv("NEXT_PUBLIC_RPC_URL", "https://my-base.example");
    expect(envDefaults().privateRpc.rpcUrls).toEqual(["https://my-base.example", ...BASE_PUBLIC_RPC_URLS]);
  });

  it("follows a config.json that names Base over an Ethereum build", () => {
    const d = envDefaults();
    expect(d.chainId).toBe(1);
    expect(d.votingScheme).toBe("zama");
    const m = mergeRuntimeConfig(d, { chainId: 8453 });
    expect(m.votingScheme).toBe("noir");
    expect(m.privateRpc.chainId).toBe(8453);
    expect(m.privateRpc.rpcUrls).toEqual([...BASE_PUBLIC_RPC_URLS]);
    expect(mergeRuntimeConfig(d, { chainId: 8453, rpcUrl: "https://my-base.example" }).privateRpc.rpcUrls).toEqual(["https://my-base.example", ...BASE_PUBLIC_RPC_URLS]);
    expect(mergeRuntimeConfig(d, { chainId: 8453, votingScheme: "zama" }).votingScheme).toBe("zama");
    expect(mergeRuntimeConfig(d, { noirBallotProof: false }).noirBallotProof).toBe(false);
    // An Ethereum config.json is unchanged.
    expect(mergeRuntimeConfig(d, { chainId: 1 }).privateRpc.rpcUrls).toEqual(d.privateRpc.rpcUrls);
    expect(mergeRuntimeConfig(d, { chainId: 1 }).votingScheme).toBe("zama");
  });

  it("reads a mainnet specifier (Nym) through Ethereum's public RPCs when the app's RPCs serve Base", () => {
    const base = new PrivateRpc({ network: "nym", chainId: 8453, rpcUrls: ["https://mainnet.base.org"] });
    expect(base.bootstrapRpcUrls()).toEqual(ETHEREUM_PUBLIC_RPC_URLS);
    const eth = new PrivateRpc({ network: "nym", chainId: 1, rpcUrls: ["https://rpc.example"] });
    expect(eth.bootstrapRpcUrls()).toEqual(["https://rpc.example"]);
    const fork = new PrivateRpc({ network: "nym", chainId: 31337, rpcUrls: ["http://127.0.0.1:8545"] });
    expect(fork.bootstrapRpcUrls()).toEqual(["http://127.0.0.1:8545"]);
    const override = new PrivateRpc({ network: "nym", chainId: 8453, rpcUrls: ["https://mainnet.base.org"], bootstrapRpcUrl: "https://eth.example" });
    expect(override.bootstrapRpcUrls()).toEqual(["https://eth.example"]);
    // Nox keeps its own Sepolia list on any app chain.
    expect(new PrivateRpc({ network: "nox", chainId: 8453, rpcUrls: ["https://mainnet.base.org"] }).bootstrapRpcUrls()[0]).toMatch(/sepolia/);
  });

  it("accepts the Base manifest's webConfig as a config.json: Base, Noir, the deployed scheme", async () => {
    const manifest = (await import("../../../contracts/deployments/8453-manifest.json")).default as { webConfig: Record<string, unknown> };
    const d = envDefaults();
    const m = mergeRuntimeConfig(d, manifest.webConfig);
    expect(m).not.toBe(d);
    expect(m.chainId).toBe(8453);
    expect(m.votingScheme).toBe("noir");
    expect(m.votingSchemeAddress).toBe(getDeployment(8453).votingScheme);
    expect(m.governorAddress).toBe(getDeployment(8453).epochGovernor);
    expect(m.privateRpc.rpcUrls).toEqual([...BASE_PUBLIC_RPC_URLS]);
    expect(zamaRelayerUrlFor(m)).toBeUndefined();
  });

  it("describes Base ballots without a relayer in the privacy routes", () => {
    expect(privacyRoutesFor("zama")).toBe(PRIVACY_ROUTES);
    const noir = privacyRoutesFor("noir");
    expect(noir.map((r) => r.id)).not.toContain("zama-relayer");
    const ballot = noir.find((r) => r.id === "noir-ballot")!;
    expect(ballot.kind).toBe("mixnet");
    expect(ballot.sees).toMatch(/No relayer/);
    expect(noir.find((r) => r.id === "chain")!.note).toMatch(/key holder/);
    expect(getAddress(BASE_EXTERNAL_ADDRESSES.usdc)).toBe(BASE_EXTERNAL_ADDRESSES.usdc);
  });
});
