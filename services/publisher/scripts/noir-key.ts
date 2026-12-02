// Noir decryptor key ceremony CLI (docs/NOIR_KEY_CEREMONY.md). Every path is given at run time; the
// tool never prints a secret scalar or a share value, and writes secret files with mode 0600 without
// ever overwriting one.
//
//   pnpm --filter @varada/publisher noir-key custody --label "varada base L0 keeper key 2026-11-14"
//   pnpm --filter @varada/publisher noir-key keygen --out <key.json> --label "<label>"
//   pnpm --filter @varada/publisher noir-key pubkey --key <key.json> [--rpc <url> --key-id <id>]
//   pnpm --filter @varada/publisher noir-key split --key <key.json> --out-dir <dir> [--threshold 2 --shares 3]
//   pnpm --filter @varada/publisher noir-key verify-share --share <share.json> [--share ...]
//   pnpm --filter @varada/publisher noir-key combine --share <a.json> --share <b.json> --out <key.json>
//   pnpm --filter @varada/publisher noir-key secret-json --key <key.json> --current <secret.json> --out <new.json>
//     merges {"noirDecryptorKey": "<sk>"} into a copy of the current Secrets Manager JSON (files only);
//     --append adds it after the keys already in the field for a rotation overlap (the field is
//     read as the keeper reads it, any accepted shape, and rewritten as comma-separated scalars)
//
// --rpc reads NoirVotingScheme.keys(id) (read-only) and checks the file's public key against it.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createPublicClient, http, toHex, type Address } from "viem";
import { base } from "viem/chains";
import { noirVotingSchemeAbi } from "@varada/sdk/abis";
import { getDeployment } from "@varada/sdk";
import {
  combineShares,
  custodyTag,
  newKeyFile,
  ownerCalls,
  parseKeyFile,
  pointHex,
  splitKey,
  verifyShare,
  type ShareFile,
} from "./noir-key-lib.js";
import { parseNoirDecryptorKeys } from "../src/keeper/noir.js";

const { positionals, values: v } = parseArgs({
  allowPositionals: true,
  options: {
    label: { type: "string" },
    out: { type: "string" },
    "out-dir": { type: "string" },
    key: { type: "string" },
    share: { type: "string", multiple: true, default: [] },
    threshold: { type: "string", default: "2" },
    shares: { type: "string", default: "3" },
    rpc: { type: "string" },
    "key-id": { type: "string" },
    scheme: { type: "string" },
    current: { type: "string" },
    field: { type: "string", default: "noirDecryptorKey" },
    append: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

/** Creates `path` with mode 0600; refuses to overwrite anything. */
function writeSecret(path: string, text: string): void {
  if (existsSync(path)) fail(`${path} exists; the tool never overwrites a key or share file`);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Parses a JSON file. A parse error names the file only: JSON.parse messages quote the input around
 * the error, which for a key, share or secret file would print part of a secret.
 */
function readJson<T>(path: string): T {
  const text = readFileSync(resolve(path), "utf8");
  try {
    return JSON.parse(text) as T;
  } catch {
    fail(`${path} is not valid JSON`);
  }
}

const schemeAddress = (): Address => (v.scheme as Address | undefined) ?? getDeployment(8453).votingScheme;

async function compareOnChain(pk: { x: bigint; y: bigint }): Promise<void> {
  if (!v.rpc) return;
  const client = createPublicClient({ chain: base, transport: http(v.rpc) });
  const scheme = schemeAddress();
  const id = v["key-id"] ? Number(v["key-id"]) : Number(await client.readContract({ address: scheme, abi: noirVotingSchemeAbi, functionName: "defaultKeyId" }));
  const [x, y] = (await client.readContract({ address: scheme, abi: noirVotingSchemeAbi, functionName: "keys", args: [id] })) as readonly [bigint, bigint];
  const same = x === pk.x && y === pk.y;
  console.log(`on chain: ${scheme} keys(${id}) ${same ? "MATCHES" : "DIFFERS FROM"} this key`);
  if (!same) process.exitCode = 1;
}

async function main(): Promise<void> {
  const cmd = positionals[0];
  if (!cmd || v.help) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 16).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    return;
  }
  switch (cmd) {
    case "custody": {
      if (!v.label) fail("--label is required");
      console.log(custodyTag(v.label));
      return;
    }
    case "keygen": {
      if (!v.out || !v.label) fail("--out and --label are required");
      const k = newKeyFile(v.label);
      writeSecret(resolve(v.out), `${JSON.stringify(k, null, 2)}\n`);
      console.log(`wrote ${v.out} (mode 0600)`);
      console.log(`public key: x=${k.pk.x}\n            y=${k.pk.y}`);
      console.log(`custody:    ${k.custody}  (keccak256 of "${k.label}")`);
      console.log("owner calls (review, then send with the owner's signer):");
      for (const c of ownerCalls({ x: BigInt(k.pk.x), y: BigInt(k.pk.y) }, k.custody, schemeAddress())) console.log(`  ${c}`);
      return;
    }
    case "pubkey": {
      if (!v.key) fail("--key is required");
      const k = parseKeyFile(readFileSync(resolve(v.key), "utf8"));
      const p = pointHex(k.pk);
      console.log(`public key: x=${p.x}\n            y=${p.y}`);
      console.log(`file states its public key: ${k.filePk ? "yes, equal to sk*G" : "no (derived from sk)"}`);
      const label = v.label ?? k.label;
      if (label) console.log(`custody:    ${custodyTag(label)}  (keccak256 of "${label}")`);
      await compareOnChain(k.pk);
      return;
    }
    case "split": {
      if (!v.key || !v["out-dir"]) fail("--key and --out-dir are required");
      const k = parseKeyFile(readFileSync(resolve(v.key), "utf8"));
      const label = v.label ?? k.label;
      if (!label) fail("the key file has no label; pass --label (it fixes the custody tag)");
      const set = splitKey({ sk: k.sk, label }, { threshold: Number(v.threshold), shares: Number(v.shares) });
      const dir = resolve(v["out-dir"]);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const s of set) {
        const p = join(dir, `noir-key-share-${s.setId.slice(2, 10)}-${s.index}-of-${s.shares}.json`);
        writeSecret(p, `${JSON.stringify(s, null, 2)}\n`);
        console.log(`wrote ${p}`);
      }
      // Prove the split recombines before anyone deletes the original.
      for (let i = 0; i < set.length; i++) {
        for (let j = i + 1; j < set.length; j++) {
          const c = combineShares([set[i]!, set[j]!]);
          if (c.sk !== k.sk) fail("internal: a share pair does not recombine to the key");
        }
      }
      console.log(`${set[0]!.threshold}-of-${set.length} split, set ${set[0]!.setId}; every pair recombines to the key. Give each holder one share file.`);
      return;
    }
    case "verify-share": {
      if (v.share.length === 0) fail("--share is required");
      for (const f of v.share) {
        const s = readJson<ShareFile>(f);
        verifyShare(s);
        console.log(`${f}: share ${s.index} of ${s.shares} (threshold ${s.threshold}) verifies against PK x=${s.pk.x}, set ${s.setId}`);
        await compareOnChain({ x: BigInt(s.pk.x), y: BigInt(s.pk.y) });
      }
      return;
    }
    case "combine": {
      if (v.share.length < 2 || !v.out) fail("at least two --share files and --out are required");
      const list = v.share.map((f) => readJson<ShareFile>(f));
      const c = combineShares(list);
      const k = newKeyFile(c.label, c.sk);
      writeSecret(resolve(v.out), `${JSON.stringify(k, null, 2)}\n`);
      console.log(`wrote ${v.out} (mode 0600): the key of PK x=${k.pk.x}`);
      await compareOnChain(c.pk);
      return;
    }
    case "secret-json": {
      if (!v.key || !v.current || !v.out) fail("--key, --current and --out are required");
      const k = parseKeyFile(readFileSync(resolve(v.key), "utf8"));
      const current = readJson<Record<string, unknown>>(v.current);
      if (!current || typeof current !== "object" || Array.isArray(current)) fail("--current must hold the secret's JSON object");
      const sk = toHex(k.sk, { size: 32 });
      // --append keeps the keys already there (rotation overlap: the keeper holds old and new). The
      // field is read exactly as the keeper reads it (one scalar, a comma list, or any of the JSON
      // shapes) and written back as a scalar list, so a JSON value is never split on its commas.
      let prev: string[] = [];
      const existing = current[v.field!];
      if (v.append && existing !== undefined) {
        if (typeof existing !== "string") fail(`the current ${v.field} is not a string; fix it before appending`);
        try {
          prev = parseNoirDecryptorKeys(existing).map((key) => toHex(key.sk, { size: 32 }));
        } catch {
          fail(`the current ${v.field} is not a decryptor key the keeper can read; fix it before appending`);
        }
      }
      if (!v.append && existing !== undefined) console.log(`note: replacing the existing ${v.field} (use --append during a rotation overlap)`);
      const next = { ...current, [v.field!]: [...new Set([...prev, sk])].join(",") };
      writeSecret(resolve(v.out), JSON.stringify(next));
      console.log(`wrote ${v.out} (mode 0600) with field ${v.field} added; fields: ${Object.keys(next).join(", ")}`);
      return;
    }
    default:
      fail(`unknown command ${cmd}`);
  }
}

// A SyntaxError's message may quote its input (a secret); every other error here names no value.
main().catch((e) => fail(e instanceof SyntaxError ? "input is not valid JSON" : (e as Error).message));
