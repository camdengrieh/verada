import { describe, expect, it } from "vitest";
import { getDeployment } from "@varada/sdk";
import { chainIdOf, readEnv, votingSchemeKindOf } from "../src/env";

const base = {
  PONDER_RPC_URL_1: "http://localhost:8545",
  START_BLOCK: "100",
  FACTORY_ADDRESS: "0x0000000000000000000000000000000000000001",
  FEE_VAULT_ADDRESS: "0x0000000000000000000000000000000000000002",
  FEE_CONSOLIDATOR_ADDRESS: "0x0000000000000000000000000000000000000006",
  QUOTE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000007",
  CAUSE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000003",
  EPOCH_GOVERNOR_ADDRESS: "0x0000000000000000000000000000000000000004",
  DONATION_DISTRIBUTOR_ADDRESS: "0x0000000000000000000000000000000000000005",
  TOKEN_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000008",
  CAUSE_CATALOG_ADDRESS: "0x000000000000000000000000000000000000000c",
  CURATOR_REGISTRY_ADDRESS: "0x000000000000000000000000000000000000000d",
  VOTING_SCHEME_ADDRESS: "0x0000000000000000000000000000000000000009",
  TAKEOVER_GOVERNOR_ADDRESS: "0x000000000000000000000000000000000000000a",
};

describe("readEnv", () => {
  it("parses a complete environment", () => {
    expect(readEnv(base).startBlock).toBe(100);
  });
  it("rejects a missing rpc url", () => {
    expect(() => readEnv({ ...base, PONDER_RPC_URL_1: undefined })).toThrow(/PONDER_RPC_URL_1/);
  });
  it("splits a comma-separated rpc list", () => {
    const urls = readEnv({ ...base, PONDER_RPC_URL_1: " https://a.example/rpc , https://b.example/eth/public,," }).rpcUrls;
    expect(urls).toEqual(["https://a.example/rpc", "https://b.example/eth/public"]);
  });
  it("rejects a non-url rpc entry", () => {
    expect(() => readEnv({ ...base, PONDER_RPC_URL_1: "https://a.example,not-a-url" })).toThrow(/not-a-url/);
  });
  it("requires the consolidator and quote registry addresses", () => {
    expect(() => readEnv({ ...base, FEE_CONSOLIDATOR_ADDRESS: undefined })).toThrow(/FEE_CONSOLIDATOR_ADDRESS/);
    expect(() => readEnv({ ...base, QUOTE_REGISTRY_ADDRESS: undefined })).toThrow(/QUOTE_REGISTRY_ADDRESS/);
  });
  it("requires the profile registry, voting scheme and takeover governor addresses", () => {
    for (const k of ["TOKEN_REGISTRY_ADDRESS", "VOTING_SCHEME_ADDRESS", "TAKEOVER_GOVERNOR_ADDRESS", "CAUSE_CATALOG_ADDRESS"]) {
      expect(() => readEnv({ ...base, [k]: undefined })).toThrow(new RegExp(k));
    }
    expect(readEnv(base).takeoverGovernor).toBe(base.TAKEOVER_GOVERNOR_ADDRESS);
  });
  it("treats the rotation governor as optional", () => {
    expect(readEnv(base).rotationGovernor).toBe("0x0000000000000000000000000000000000000000");
    const gov = "0x000000000000000000000000000000000000000e";
    expect(readEnv({ ...base, ROTATION_GOVERNOR_ADDRESS: gov }).rotationGovernor).toBe(gov);
    expect(() => readEnv({ ...base, ROTATION_GOVERNOR_ADDRESS: "0x12" })).toThrow(/ROTATION_GOVERNOR_ADDRESS/);
  });
  it("rejects a zero start block", () => {
    expect(() => readEnv({ ...base, START_BLOCK: "0" })).toThrow(/START_BLOCK/);
  });
  it("rejects a malformed address", () => {
    expect(() => readEnv({ ...base, FACTORY_ADDRESS: "0x12" })).toThrow(/FACTORY_ADDRESS/);
  });
  it("keeps Ethereum in env mode as before: chain 1, Zama, the mainnet chain key", () => {
    const e = readEnv(base);
    expect(e).toMatchObject({ chainId: 1, chainName: "mainnet", source: "env", votingSchemeKind: "zama", endaomentOrgDonations: true });
    expect(e.ethGetLogsBlockRange).toBeUndefined();
    expect(readEnv({ ...base, PONDER_RPC_URL_1: undefined, ETH_RPC_URL: "https://eth.example" }).rpcUrls).toEqual(["https://eth.example"]);
  });
  it("requires START_BLOCK once any address is set", () => {
    expect(() => readEnv({ ...base, START_BLOCK: undefined })).toThrow(/START_BLOCK/);
  });
});

describe("readEnv from the bundled deployment record", () => {
  it("indexes Base with only CHAIN_ID and an RPC: Noir scheme, record addresses and deploy block", () => {
    const rec = getDeployment(8453);
    const e = readEnv({ CHAIN_ID: "8453", PONDER_RPC_URL_8453: "https://base.example" });
    expect(e).toMatchObject({
      chainId: 8453,
      chainName: "base",
      source: "record",
      votingSchemeKind: "noir",
      startBlock: 57393212,
      factory: rec.factory,
      votingScheme: "0x3371fD6226D48FdD7DC7fa51849386e9933861fF",
      epochGovernor: "0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6",
      tokenRegistry: rec.profileRegistry,
      curatorRegistry: rec.curatorRegistry,
      rotationGovernor: "0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5",
      endaomentStartBlock: 57393212,
    });
  });
  it("reads Ethereum's record as Zama", () => {
    const e = readEnv({ PONDER_RPC_URL_1: "https://eth.example" });
    expect(e).toMatchObject({ chainId: 1, source: "record", votingSchemeKind: "zama", startBlock: 26359850 });
    expect(e.votingScheme).toBe(getDeployment(1).votingScheme);
  });
  it("takes the RPC of the chain, never another chain's", () => {
    expect(() => readEnv({ CHAIN_ID: "8453", PONDER_RPC_URL_1: "https://eth.example" })).toThrow(/PONDER_RPC_URL_8453/);
    expect(readEnv({ CHAIN_ID: "8453", BASE_RPC_URL: "https://a.example, https://b.example" }).rpcUrls).toHaveLength(2);
  });
  it("accepts a start block override, getLogs range, polling interval and the Endaoment switch", () => {
    const e = readEnv({
      CHAIN_ID: "8453",
      PONDER_RPC_URL_8453: "https://base.example",
      START_BLOCK: "58000000",
      ETH_GET_LOGS_BLOCK_RANGE: "50000",
      POLLING_INTERVAL_MS: "2000",
      ENDAOMENT_ORG_DONATIONS: "off",
    });
    expect(e).toMatchObject({ startBlock: 58000000, ethGetLogsBlockRange: 50000, pollingInterval: 2000, endaomentOrgDonations: false });
    expect(() => readEnv({ CHAIN_ID: "8453", BASE_RPC_URL: "https://b.example", ENDAOMENT_ORG_DONATIONS: "maybe" })).toThrow(/ENDAOMENT_ORG_DONATIONS/);
    expect(() => readEnv({ CHAIN_ID: "8453", BASE_RPC_URL: "https://b.example", ETH_GET_LOGS_BLOCK_RANGE: "0" })).toThrow(/ETH_GET_LOGS_BLOCK_RANGE/);
  });
  it("rejects chains that are not production chains", () => {
    expect(() => chainIdOf({ CHAIN_ID: "84532" })).toThrow(/CHAIN_ID/);
    expect(() => chainIdOf({ CHAIN_ID: "base" })).toThrow(/CHAIN_ID/);
    expect(chainIdOf({})).toBe(1);
  });
  it("derives the scheme kind from the record, a forced value, or the chain default", () => {
    expect(votingSchemeKindOf({ CHAIN_ID: "8453" })).toBe("noir");
    expect(votingSchemeKindOf({})).toBe("zama");
    expect(votingSchemeKindOf({ VOTING_SCHEME_KIND: "noir" })).toBe("noir");
    // Another scheme address than the record's: the chain default.
    expect(votingSchemeKindOf({ CHAIN_ID: "8453", VOTING_SCHEME_ADDRESS: "0x0000000000000000000000000000000000000009" })).toBe("noir");
    expect(() => votingSchemeKindOf({ VOTING_SCHEME_KIND: "fhe" })).toThrow(/VOTING_SCHEME_KIND/);
  });
});
