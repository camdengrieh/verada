import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatShellEnv, readDeploymentRecords, releaseConfig, votingSchemeOfRecord } from "../src/release-config.js";
// Cross-check: the scheme rule must agree with the SDK's, which reads the same records.
import { getDeployment, votingSchemeOf } from "../../sdk/src/index.js";

const DEPLOYMENTS = resolve(__dirname, "../../../contracts/deployments");
const base = readDeploymentRecords(join(DEPLOYMENTS, "8453.json"));
const eth = readDeploymentRecords(join(DEPLOYMENTS, "1.json"));
const PROD = {
  indexerUrls: "https://base-indexer.example.net/, https://mirror.example.net",
  publisherUrl: "https://publisher.example.net",
  swarmGatewayUrl: "https://gw.example.net",
};

describe("release config", () => {
  it("reads Base as Noir and Ethereum as Zama, like the SDK", () => {
    expect(votingSchemeOfRecord(base.record)).toBe("noir");
    expect(votingSchemeOfRecord(eth.record)).toBe("zama");
    expect(votingSchemeOf(getDeployment(8453))).toBe("noir");
    expect(votingSchemeOf(getDeployment(1))).toBe("zama");
  });

  it("builds the Base release from 8453.json with the Noir scheme and no relayer", () => {
    const rc = releaseConfig(base.record, PROD, base.live);
    expect(rc.chainId).toBe(8453);
    expect(rc.votingScheme).toBe("noir");
    expect(rc.env.NEXT_PUBLIC_CHAIN_ID).toBe("8453");
    expect(rc.env.NEXT_PUBLIC_VOTING_SCHEME_ADDRESS).toBe("0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
    expect(rc.env.NEXT_PUBLIC_FACTORY_ADDRESS).toBe("0x1d4615499863aBb668db5996BFAD0665a2F735b0");
    expect(rc.env.NEXT_PUBLIC_GOVERNOR_ADDRESS).toBe("0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6");
    expect(rc.env.NEXT_PUBLIC_FACTORY_DEPLOY_BLOCK).toBe("57393212");
    expect(rc.env.NEXT_PUBLIC_ZAMA_RELAYER_URL).toBe("");
    expect(rc.env.NEXT_PUBLIC_ENS_PARENT_NAME).toBe("varada.eth");
    expect(rc.env.NEXT_PUBLIC_PRIVATE_RPC_URLS).toContain("https://mainnet.base.org");
    expect(rc.env.NEXT_PUBLIC_VOTING_SCHEME).toBe("noir");
    expect(rc.env.NEXT_PUBLIC_RPC_URL).toBe("");
    expect(formatShellEnv(rc.env)).toContain("unset NEXT_PUBLIC_RPC_URL");
    expect(rc.runtime).toMatchObject({
      chainId: 8453,
      votingScheme: "noir",
      indexerUrls: ["https://base-indexer.example.net", "https://mirror.example.net"],
      publisherUrl: "https://publisher.example.net",
      votingSchemeAddress: "0x3371fD6226D48FdD7DC7fa51849386e9933861fF",
      factoryDeployBlock: 57393212,
      ensParentName: "varada.eth",
    });
    expect(rc.runtime).not.toHaveProperty("zamaRelayerUrl");
  });

  it("keeps the Ethereum release as today (Zama, web default RPCs)", () => {
    const rc = releaseConfig(eth.record, { ...PROD, zamaRelayerUrl: "https://relayer.example.net" }, eth.live);
    expect(rc.votingScheme).toBe("zama");
    expect(rc.env.NEXT_PUBLIC_VOTING_SCHEME).toBe("zama");
    expect(rc.runtime.votingScheme).toBe("zama");
    expect(rc.env.NEXT_PUBLIC_CHAIN_ID).toBe("1");
    expect(rc.env.NEXT_PUBLIC_VOTING_SCHEME_ADDRESS).toBe(eth.record.votingScheme);
    expect(rc.env.NEXT_PUBLIC_PRIVATE_RPC_URLS).toBe("");
    expect(rc.runtime.zamaRelayerUrl).toBe("https://relayer.example.net");
    expect(rc.runtime.privateRpc).toEqual({ network: "nym" });
  });

  it("refuses what would break the live site", () => {
    expect(() => releaseConfig(base.record, {})).toThrow(/INDEXER_URLS is required/);
    expect(() => releaseConfig(base.record, { ...PROD, indexerUrls: "http://localhost:42069" })).toThrow(/local address/);
    expect(() => releaseConfig(base.record, { ...PROD, publisherUrl: "http://publisher.example.net" })).toThrow(/must be https/);
    expect(() => releaseConfig(base.record, { ...PROD, zamaRelayerUrl: "https://relayer.example.net" })).toThrow(/Noir/);
    const { tallyVerifier: _t, ...noNoir } = base.record;
    expect(() => releaseConfig(noNoir, PROD)).toThrow(/Noir fields/);
    expect(() => releaseConfig({ ...base.record, chainId: 84532 }, PROD)).toThrow(/production chain/);
    expect(() => releaseConfig(base.record, PROD, { chainId: 1 })).toThrow(/live record/);
    expect(() => releaseConfig({ ...base.record, curatorRegistry: "0x" + "0".repeat(40) }, PROD)).toThrow(/curatorRegistry/);
  });

  it("allows a dry run without service URLs, with a warning", () => {
    const rc = releaseConfig(base.record, { dryRun: true });
    expect(rc.warnings.join(" ")).toMatch(/INDEXER_URLS/);
    expect(rc.runtime).not.toHaveProperty("indexerUrls");
  });

  it("builds an Ethereum release without an indexer and with a migration notice", () => {
    const notice = "  Varada is migrating to Base.\nThis is the Ethereum mainnet version. ";
    const rc = releaseConfig(eth.record, { publisherUrl: PROD.publisherUrl, noIndexer: true, siteNotice: notice }, eth.live);
    expect(rc.runtime.indexerUrls).toEqual([]);
    expect(rc.env.NEXT_PUBLIC_INDEXER_URLS).toBe("");
    expect(rc.runtime.siteNotice).toBe("Varada is migrating to Base. This is the Ethereum mainnet version.");
    expect(rc.env.NEXT_PUBLIC_SITE_NOTICE).toBe("Varada is migrating to Base. This is the Ethereum mainnet version.");
    expect(rc.warnings.join(" ")).toMatch(/NO_INDEXER/);
    // The build must see an empty list, not an unset variable (unset falls back to localhost).
    const lines = formatShellEnv(rc.env);
    expect(lines).toContain("export NEXT_PUBLIC_INDEXER_URLS=''");
    expect(lines).not.toContain("unset NEXT_PUBLIC_INDEXER_URLS");
    expect(lines).toContain("export NEXT_PUBLIC_SITE_NOTICE='Varada is migrating to Base. This is the Ethereum mainnet version.'");
  });

  it("refuses NO_INDEXER together with indexer URLs, and an over-long notice; no notice leaves the variable unset", () => {
    expect(() => releaseConfig(eth.record, { ...PROD, noIndexer: true })).toThrow(/choose one/);
    expect(() => releaseConfig(eth.record, { ...PROD, siteNotice: "x".repeat(301) })).toThrow(/limit is 300/);
    const rc = releaseConfig(eth.record, PROD, eth.live);
    expect(rc.runtime).not.toHaveProperty("siteNotice");
    expect(formatShellEnv(rc.env)).toContain("unset NEXT_PUBLIC_SITE_NOTICE");
  });

  it("quotes shell values and unsets empty ones", () => {
    expect(formatShellEnv({ A: "x'y", B: "" })).toBe("export A='x'\\''y'\nunset B");
  });

  it("the CLI prints env lines and writes config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "relcfg-"));
    const out = join(dir, "config.json");
    const stdout = execFileSync(
      process.execPath,
      [resolve(__dirname, "../bin/varada-publish.mjs"), "release-config", "--deployments", join(DEPLOYMENTS, "8453.json"), "--out", out],
      { env: { ...process.env, ...{ INDEXER_URLS: PROD.indexerUrls, PUBLISHER_URL: PROD.publisherUrl } }, encoding: "utf8" },
    );
    expect(stdout).toContain("export NEXT_PUBLIC_CHAIN_ID='8453'");
    expect(stdout).toContain("unset NEXT_PUBLIC_ZAMA_RELAYER_URL");
    expect(stdout).toContain("export RELEASE_VOTING_SCHEME='noir'");
    expect(JSON.parse(readFileSync(out, "utf8")).chainId).toBe(8453);
  });
});
