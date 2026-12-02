/**
 * Generates a Noir decryptor keypair in the format the keeper reads (`NOIR_DECRYPTOR_KEY`,
 * Secrets Manager field `noirDecryptorKey`; see README "Noir tally prover"):
 *   {"chainId":8453,"createdAt":"…","sk":"0x…","pk":{"x":"0x…","y":"0x…"}}
 * Writes it to the given path with mode 0600 (refusing to overwrite) and prints only the public
 * key, for `NoirVotingScheme.addKey(x, y, custody)`.
 *   node_modules/.bin/tsx scripts/noir-keygen.ts <out.json> [chainId]
 */
import { writeFileSync } from "node:fs";
import { noirKeygen } from "@varada/sdk/noir";
import { formatNoirDecryptorKey, parseNoirDecryptorKeys } from "../src/keeper/noir.js";

const [out, chain = "8453"] = process.argv.slice(2);
if (!out) {
  console.error("usage: noir-keygen.ts <out.json> [chainId]");
  process.exit(2);
}
const key = noirKeygen();
const text = formatNoirDecryptorKey(key, { chainId: Number(chain), createdAt: new Date().toISOString() });
parseNoirDecryptorKeys(text); // round trip: the keeper reads exactly this
writeFileSync(out, `${text}\n`, { mode: 0o600, flag: "wx" });
const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
console.log(JSON.stringify({ written: out, pk: { x: hex(key.pk.x), y: hex(key.pk.y) } }));
