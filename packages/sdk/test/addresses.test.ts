import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  BASE_EXTERNAL_ADDRESSES,
  DEPLOYMENT_KEYS,
  EXTERNAL_ADDRESSES,
  EXTERNAL_ADDRESSES_BY_CHAIN,
  PLACEHOLDER_DEPLOYMENT,
  SETTLEMENT_ASSET,
  ZAMA_ADDRESSES,
  externalAddressesOf,
  getChainConfig,
  getDeployment,
  isDeployed,
  loadDeployment,
  votingSchemeOf,
} from "../src/addresses.js";
import { BASE_CHAIN_ID, CHAIN_ID, SUPPORTED_CHAIN_IDS, chain, chainById, isSupportedChainId } from "../src/chain.js";
import { DEFAULT_ENVIRONMENT, swapEnvironmentOf } from "../src/swap/constants.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

describe("addresses", () => {
  it("ships zero-address placeholders", () => {
    expect(isDeployed(PLACEHOLDER_DEPLOYMENT)).toBe(false);
    for (const k of DEPLOYMENT_KEYS) expect(PLACEHOLDER_DEPLOYMENT[k]).toBe(zeroAddress);
  });

  it("exposes checksummed external addresses", () => {
    expect(EXTERNAL_ADDRESSES.weth).toBe("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");
    expect(EXTERNAL_ADDRESSES.poolManager).toBe("0x000000000004444c5dc75cB358380D2e3dE08A90");
  });

  it("loads and normalizes a deployment", () => {
    const input: Record<string, unknown> = { chainId: 1, deployBlock: "123" };
    DEPLOYMENT_KEYS.forEach((k, i) => (input[k] = addr(i + 1)));
    const d = loadDeployment(input);
    expect(d.deployBlock).toBe(123n);
    expect(isDeployed(d)).toBe(true);
  });

  it("rejects wrong chain, missing and malformed fields", () => {
    const base: Record<string, unknown> = { chainId: 1 };
    DEPLOYMENT_KEYS.forEach((k, i) => (base[k] = addr(i + 1)));
    expect(() => loadDeployment({ ...base, chainId: 5 })).toThrow();
    expect(() => loadDeployment({ ...base, factory: "0x123" })).toThrow();
    const { feeVault: _omit, ...rest } = base;
    expect(() => loadDeployment(rest)).toThrow();
    expect(() => loadDeployment(null)).toThrow();
  });
});

describe("per-chain configuration", () => {
  const record = (id: number) =>
    JSON.parse(readFileSync(fileURLToPath(new URL(`../../../contracts/deployments/${id}.json`, import.meta.url)), "utf8")) as Record<string, unknown>;
  const live = (id: number) =>
    JSON.parse(readFileSync(fileURLToPath(new URL(`../../../contracts/deployments/${id}-live.json`, import.meta.url)), "utf8")) as Record<string, string>;

  it("keeps the unparameterised exports on Ethereum mainnet", () => {
    expect(CHAIN_ID).toBe(1);
    expect(chain.id).toBe(1);
    expect(SETTLEMENT_ASSET).toBe(EXTERNAL_ADDRESSES.usdc);
    expect(EXTERNAL_ADDRESSES_BY_CHAIN[1]).toBe(EXTERNAL_ADDRESSES);
    expect(DEFAULT_ENVIRONMENT).toEqual(swapEnvironmentOf(1));
  });

  it("bundles the reviewed records of both chains (in sync with contracts/deployments)", () => {
    expect(() => execFileSync("node", [fileURLToPath(new URL("../scripts/gen-deployments.mjs", import.meta.url)), "--check"], { stdio: "pipe" })).not.toThrow();
    for (const id of SUPPORTED_CHAIN_IDS) {
      const d = getDeployment(id);
      const rec = record(id);
      expect(d.chainId).toBe(id);
      expect(d.deployBlock).toBe(BigInt(rec.deployBlock as number));
      for (const k of DEPLOYMENT_KEYS) expect(d[k]).toBe(getAddress(rec[k] as string));
      expect(d.live).toEqual({ liveHook: getAddress(live(id).liveHook!), liveVault: getAddress(live(id).liveVault!), rotationGovernor: getAddress(live(id).rotationGovernor!) });
      expect(isDeployed(d)).toBe(true);
    }
  });

  it("Ethereum stays on Zama, Base is Noir, read from the records", () => {
    const eth = getChainConfig(1);
    expect(eth.votingScheme).toBe("zama");
    expect(eth.deployment.noir).toBeUndefined();
    expect(eth.zama).toBe(ZAMA_ADDRESSES);
    expect(eth.chain.id).toBe(1);

    const b = getChainConfig(BASE_CHAIN_ID);
    expect(b.chain.id).toBe(8453);
    expect(b.votingScheme).toBe("noir");
    expect(b.zama).toBeUndefined();
    expect(b.deployment.votingScheme).toBe("0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
    expect(b.deployment.noir).toEqual({
      tallyVerifier: "0xE51FCD5b8F8b298d92AE4e47EC41263b0a517d21",
      ballotChain: "0xC160d81706421cC3C4C905DC73c896E96f794316",
      transcriptLib: "0x92ae71dbf3580f1474DeA68d95721A1cA971BcDA",
      keyId: 1,
      // keys(1) on Base, read back with `cast call <scheme> 'keys(uint32)(uint256,uint256)' 1`.
      keys: {
        1: {
          x: 0x2256777c4da8e9bc8cc7801092436456dc7cba8f6b4f91204b34d6b2cc8d85ffn,
          y: 0x13a5df3a44f8e1264605a7d3528d540e69e459c4b836477b309b484cc6234815n,
        },
      },
    });
    expect(b.deployment.resolver).toBe(zeroAddress);
    expect(b.settlementAsset).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    expect(b.external).toBe(BASE_EXTERNAL_ADDRESSES);
    expect(swapEnvironmentOf(8453).poolManager).toBe("0x498581fF718922c3f8e6A244956aF099B2652b2b");
    expect(votingSchemeOf(b.deployment)).toBe("noir");
  });

  it("validates Base records: Noir fields required, resolver may be zero", () => {
    const rec = record(8453);
    expect(loadDeployment(rec).votingSchemeKind).toBe("noir");
    expect(() => loadDeployment(rec, 1)).toThrow();
    const { ballotChain: _b, ...noBallotChain } = rec;
    expect(() => loadDeployment(noBallotChain)).toThrow(/ballotChain/);
    expect(() => loadDeployment({ ...rec, noirKeyId: 0 })).toThrow(/noirKeyId/);
    expect(() => loadDeployment({ ...rec, tallyVerifier: "0x12" })).toThrow(/tallyVerifier/);
    expect(isDeployed({ ...loadDeployment(rec), factory: zeroAddress })).toBe(false);
  });

  it("requires pinned Noir keys: the default key id listed, every point on Grumpkin", () => {
    const rec = record(8453);
    const pin = (rec.noirKeys as Record<string, { x: string; y: string }>)["1"]!;
    const { noirKeys: _k, ...noKeys } = rec;
    expect(() => loadDeployment(noKeys)).toThrow(/noirKeys/);
    expect(() => loadDeployment({ ...rec, noirKeys: {} })).toThrow(/noirKeys is empty/);
    expect(() => loadDeployment({ ...rec, noirKeys: [pin] })).toThrow(/noirKeys/);
    // The default key id must be pinned.
    expect(() => loadDeployment({ ...rec, noirKeys: { 2: pin } })).toThrow(/no entry for noirKeyId 1/);
    expect(() => loadDeployment({ ...rec, noirKeys: { 0: pin } })).toThrow(/positive uint32/);
    expect(() => loadDeployment({ ...rec, noirKeys: { 1: { x: pin.x, y: "0x02" } } })).toThrow(/not a Grumpkin point/);
    expect(() => loadDeployment({ ...rec, noirKeys: { 1: { x: pin.x } } })).toThrow(/\{x, y\}/);
    expect(() => loadDeployment({ ...rec, noirKeys: { 1: { x: BigInt(pin.x).toString(), y: pin.y } } })).toThrow(/0x hex/);
    // A rotation lists the new key next to the old one.
    const g = { x: "0x01", y: `0x${(17631683881184975370165255887551781615748388533673675138860n).toString(16)}` };
    const two = loadDeployment({ ...rec, noirKeys: { 1: pin, 2: g } });
    expect(Object.keys(two.noir!.keys)).toEqual(["1", "2"]);
    expect(two.noir!.keys[2]).toEqual({ x: 1n, y: 17631683881184975370165255887551781615748388533673675138860n });
    expect(Object.isFrozen(two.noir!.keys)).toBe(true);
  });

  it("lets an Ethereum record opt into Noir through its own fields", () => {
    const g = { x: "0x01", y: `0x${(17631683881184975370165255887551781615748388533673675138860n).toString(16)}` };
    const rec = { ...record(1), tallyVerifier: addr(1), ballotChain: addr(2), transcriptLib: addr(3), noirKeyId: 2, noirKeys: { 2: g } };
    const d = loadDeployment(rec);
    expect(d.votingSchemeKind).toBe("noir");
    expect(d.noir?.keyId).toBe(2);
    expect(isDeployed({ ...loadDeployment(record(1)), resolver: zeroAddress })).toBe(false);
  });

  it("rejects unsupported chains", () => {
    expect(isSupportedChainId(10)).toBe(false);
    expect(() => getChainConfig(10)).toThrow(/unsupported/);
    expect(() => externalAddressesOf(31337)).toThrow();
    expect(chainById(8453).id).toBe(8453);
  });
});
