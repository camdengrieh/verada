// Writes the Noir ballot assets the web app serves from `public/noir/` (design 9.2 step 4):
//  - ballot.json: the compiled ballot circuit, copied from @varada/sdk (circuits/ballot.json).
//  - ballot-srs.json: the first 8,193 G1 points and the G2 point of the Aztec Ignition BN254 CRS,
//    hex in JSON (hex, not base64: random base64 trips the repository's text hygiene check), which bb.js needs to prove the ballot circuit (4,328 gates). Served by the
//    site itself so the browser never asks Aztec's CDN (bb.js would fetch 2^20 points, 64 MB).
//    Text, because the site bundle holds no binary files outside assets/ (verify-export). Taken
//    from the local bb CRS cache (~/.bb-crs, written by native bb) when present, else downloaded
//    with a range request from Aztec's CRS host; either way checked against the pinned SHA-256.
// test/noir-assets.test.ts pins the circuit to the SDK's and the CRS slice to its SHA-256.
//
// Usage: node scripts/noir-assets.mjs
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "public", "noir");
const sdkCircuit = join(here, "..", "..", "..", "packages", "sdk", "circuits", "ballot.json");
const POINTS = 8193;
const CRS_HOST = "https://crs.aztec-cdn.foundation";

async function g1Slice() {
  const local = join(homedir(), ".bb-crs", "bn254_g1.dat");
  if (existsSync(local)) return readFileSync(local).subarray(0, POINTS * 64);
  const res = await fetch(`${CRS_HOST}/g1.dat`, { headers: { Range: `bytes=0-${POINTS * 64 - 1}` } });
  if (!res.ok) throw new Error(`g1.dat: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function g2() {
  const local = join(homedir(), ".bb-crs", "bn254_g2.dat");
  if (existsSync(local)) return readFileSync(local);
  const res = await fetch(`${CRS_HOST}/g2.dat`);
  if (!res.ok) throw new Error(`g2.dat: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** SHA-256 of bytes 0..524351 of Aztec's g1.dat and of its g2.dat (checked 2026-11-23). */
export const SRS_SHA256 = {
  g1: "ec2c34c509679e6152dee93f36f50d93def31809e1be0f0519036dcba8fdc2cb",
  g2: "01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f",
};

const sha = (b) => createHash("sha256").update(b).digest("hex");

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "ballot.json"), readFileSync(sdkCircuit));
const g1 = await g1Slice();
const g2b = await g2();
if (sha(g1) !== SRS_SHA256.g1 || sha(g2b) !== SRS_SHA256.g2) throw new Error("the CRS slice does not match the pinned SHA-256");
const srs = { source: "Aztec Ignition BN254 CRS (g1.dat bytes 0..points*64, g2.dat)", points: POINTS, sha256: SRS_SHA256, g1: g1.toString("hex"), g2: g2b.toString("hex") };
writeFileSync(join(out, "ballot-srs.json"), JSON.stringify(srs) + "\n");
console.log(`public/noir: ballot.json, ballot-srs.json (${POINTS} points)`);
