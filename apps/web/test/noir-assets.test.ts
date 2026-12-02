// The ballot assets the site serves (public/noir/, written by scripts/noir-assets.mjs) are the
// SDK's compiled circuit and the Ignition CRS slice bb.js needs: drift fails here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NOIR_COMPILER_VERSION } from "@varada/sdk/noir";
import { BALLOT_SRS_POINTS } from "@/lib/noir/ballot-protocol";
import { ballotAssetUrls, NOIR_ASSET_PATHS } from "@/lib/noir/ballot-client";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("Noir static assets", () => {
  it("ships the SDK's ballot circuit unchanged", () => {
    const served = read(`../public/${NOIR_ASSET_PATHS.circuit}`);
    expect(served.equals(read("../../../packages/sdk/circuits/ballot.json"))).toBe(true);
    expect(JSON.parse(served.toString()).noir_version).toBe(NOIR_COMPILER_VERSION);
  });

  it("ships the first 8,193 points of the Ignition BN254 CRS and its G2 point", () => {
    const file = JSON.parse(read(`../public/${NOIR_ASSET_PATHS.srs}`).toString()) as { points: number; g1: string; g2: string };
    expect(file.points).toBe(BALLOT_SRS_POINTS);
    const g1 = Buffer.from(file.g1, "hex");
    const g2 = Buffer.from(file.g2, "hex");
    expect(g1.length).toBe(BALLOT_SRS_POINTS * 64);
    expect(g2.length).toBe(128);
    // Equal to bytes 0..524351 of https://crs.aztec-cdn.foundation/g1.dat and to its g2.dat (checked 2026-11-23).
    expect(sha(g1)).toBe("ec2c34c509679e6152dee93f36f50d93def31809e1be0f0519036dcba8fdc2cb");
    expect(sha(g2)).toBe("01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f");
  });

  it("resolves the asset URLs against the site root, wherever it is served", () => {
    expect(ballotAssetUrls("/bzz/abc/", "https://gw.example/bzz/abc/governance/").circuitUrl).toBe("https://gw.example/bzz/abc/noir/ballot.json");
    expect(ballotAssetUrls("/", "https://varada.eth.limo/token/?label=x").srsUrl).toBe("https://varada.eth.limo/noir/ballot-srs.json");
  });
});
