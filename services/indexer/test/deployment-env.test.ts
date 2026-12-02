import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readEnv } from "../src/env";
import { deploymentRows, formatRows } from "../scripts/deployment-env";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const main = {
  chainId: 1,
  deployBlock: 23456789,
  factory: addr(1),
  hook: addr(20),
  lpLocker: addr(21),
  feeVault: addr(2),
  feeConsolidator: addr(3),
  quoteRegistry: addr(4),
  causeRegistry: addr(5),
  causeCatalog: addr(6),
  epochGovernor: addr(7),
  donationDistributor: addr(8),
  profileRegistry: addr(9),
  resolver: addr(22),
  takeoverGovernor: addr(10),
  votingScheme: addr(11),
  curatorRegistry: addr(12),
};
const live = { chainId: 1, rotationGovernor: addr(13), liveVault: addr(14), liveHook: addr(15) };

describe("deploymentRows", () => {
  it("produces an environment the indexer accepts, with the deploy block as backfill start", () => {
    const env = Object.fromEntries(deploymentRows(main, live).map((r) => [r.env, r.value]));
    const parsed = readEnv({ PONDER_RPC_URL_1: "http://localhost:8545", ...env });
    expect(parsed.startBlock).toBe(23456789);
    expect(parsed.factory).toBe(addr(1));
    expect(parsed.tokenRegistry).toBe(addr(9));
    expect(parsed.rotationGovernor).toBe(addr(13));
  });
  it("leaves the rotation governor out without a live record", () => {
    expect(deploymentRows(main).some((r) => r.env === "ROTATION_GOVERNOR_ADDRESS")).toBe(false);
  });
  it("prints cdk flags and env lines", () => {
    const rows = deploymentRows(main, live);
    expect(formatRows(rows, "cdk")).toContain("-c startBlock=23456789");
    expect(formatRows(rows, "cdk")).toContain(`-c tokenRegistryAddress=${addr(9)}`);
    expect(formatRows(rows, "env")).toContain("START_BLOCK=23456789");
    expect(formatRows(rows, "env")).toContain("CHAIN_ID=1");
    expect(formatRows(rows, "cdk")).not.toContain("chainId");
  });
  it("turns the Base records into a Noir environment the indexer accepts", () => {
    const dir = new URL("../../../contracts/deployments/", import.meta.url);
    const base = JSON.parse(readFileSync(new URL("8453.json", dir), "utf8"));
    const baseLive = JSON.parse(readFileSync(new URL("8453-live.json", dir), "utf8"));
    const env = Object.fromEntries(deploymentRows(base, baseLive).map((r) => [r.env, r.value]));
    expect(env).toMatchObject({ CHAIN_ID: "8453", VOTING_SCHEME_KIND: "noir", START_BLOCK: "57393212" });
    const parsed = readEnv({ PONDER_RPC_URL_8453: "https://base.example", ...env });
    expect(parsed).toMatchObject({ chainId: 8453, chainName: "base", source: "env", votingSchemeKind: "noir" });
    expect(parsed.votingScheme).toBe("0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
    expect(parsed.rotationGovernor).toBe("0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5");
    // Ethereum's own records still read as Zama on chain 1.
    const eth = JSON.parse(readFileSync(new URL("1.json", dir), "utf8"));
    expect(Object.fromEntries(deploymentRows(eth).map((r) => [r.env, r.value]))).toMatchObject({ CHAIN_ID: "1", VOTING_SCHEME_KIND: "zama" });
  });
  it("rejects a missing block, a bad address and a chain mismatch", () => {
    expect(() => deploymentRows({ ...main, deployBlock: 0 })).toThrow(/deployBlock/);
    expect(() => deploymentRows({ ...main, factory: "0x12" })).toThrow(/factory/);
    expect(() => deploymentRows(main, { ...live, chainId: 11155111 })).toThrow(/different chain/);
    expect(() => deploymentRows({ ...main, chainId: 10 })).toThrow(/not 1 or 8453/);
  });
});
