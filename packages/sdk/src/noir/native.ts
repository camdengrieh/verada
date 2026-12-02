// Node only (`@varada/sdk/noir/native`): proving with the native `bb` CLI, as the keeper does in
// its container (design 9.3 step 5). Pin bb to `BB_VERSION`.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bytesToHex, type Hex } from "viem";
import { NOIR_CIRCUIT_FILES, type NoirCircuitName, type NoirCompiledCircuit } from "./circuits.js";
import type { NoirProof } from "./prover.js";

const run = promisify(execFile);
const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Absolute path of a circuit JSON shipped with the SDK. */
export function noirCircuitPath(name: NoirCircuitName): string {
  return join(pkgRoot, NOIR_CIRCUIT_FILES[name]);
}

/** Reads a circuit shipped with the SDK. */
export async function readNoirCircuit(name: NoirCircuitName): Promise<NoirCompiledCircuit> {
  return JSON.parse(await readFile(noirCircuitPath(name), "utf8")) as NoirCompiledCircuit;
}

export interface NativeBbOptions {
  /** bb binary (default `$BB`, else `~/.bb/bb`). */
  bb?: string;
}

const bbPath = (o: NativeBbOptions) => o.bb ?? process.env.BB ?? `${process.env.HOME ?? ""}/.bb/bb`;

async function withCircuitFile<T>(circuit: NoirCompiledCircuit | string, fn: (path: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "varada-noir-"));
  try {
    let path = typeof circuit === "string" ? circuit : join(dir, "circuit.json");
    if (typeof circuit !== "string") await writeFile(path, JSON.stringify(circuit));
    path = resolve(path);
    return await fn(path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const words = (buf: Uint8Array): Hex[] => {
  const out: Hex[] = [];
  for (let i = 0; i < buf.length; i += 32) out.push(bytesToHex(buf.subarray(i, i + 32)));
  return out;
};

/**
 * `bb prove -t evm` (UltraHonk, ZK, keccak transcript): the proof the deployed TallyVerifier
 * accepts. `circuit` is the compiled JSON or a path to it. The witness is written to a private
 * temp dir that is removed afterwards.
 */
export async function proveNative(
  circuit: NoirCompiledCircuit | string,
  witness: Uint8Array,
  opts: NativeBbOptions & { vk?: string } = {},
): Promise<NoirProof> {
  return withCircuitFile(circuit, async (path, dir) => {
    const w = join(dir, "witness.gz");
    await writeFile(w, witness, { mode: 0o600 });
    // `--write_vk` computes the VK alongside (bb needs one); pass `vk` to reuse a cached one.
    const vk = opts.vk ? ["-k", resolve(opts.vk)] : ["--write_vk"];
    await run(bbPath(opts), ["prove", "-b", path, "-w", w, "-o", dir, "-t", "evm", ...vk], { maxBuffer: 64 << 20 });
    const proof = await readFile(join(dir, "proof"));
    const pi = await readFile(join(dir, "public_inputs"));
    return { proof: bytesToHex(proof), publicInputs: words(pi) };
  });
}

/** `bb write_vk -t evm` and its hash (compare with `NOIR_TALLY_VK_HASH`). */
export async function vkHashNative(circuit: NoirCompiledCircuit | string, opts: NativeBbOptions = {}): Promise<Hex> {
  return withCircuitFile(circuit, async (path, dir) => {
    await run(bbPath(opts), ["write_vk", "-b", path, "-o", dir, "-t", "evm"], { maxBuffer: 64 << 20 });
    return bytesToHex(await readFile(join(dir, "vk_hash")));
  });
}
