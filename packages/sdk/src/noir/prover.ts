// Circuit execution and proving through noir_js and bb.js. Both are optional peer dependencies,
// loaded with dynamic imports on first use, so importing `@varada/sdk/noir` never pulls in WASM.
// Every helper takes the compiled circuit JSON (see `./circuits.ts`).
import { bytesToHex, type Hex } from "viem";
import { NOIR_MAX_OPTIONS } from "./ballot.js";
import { ballotCircuitInputs, encodeNoirBallot, encryptBallot, type EncryptBallotParams, type NoirBallot } from "./ballot.js";
import type { NoirCompiledCircuit } from "./circuits.js";
import { randomScalar } from "./grumpkin.js";
import type { TallyBatchOutput, TallyCircuitInputs } from "./tally.js";

type NoirJs = typeof import("@noir-lang/noir_js");
type BbJs = typeof import("@aztec/bb.js");

let noirJs: Promise<NoirJs> | undefined;
let bbJs: Promise<BbJs> | undefined;

function missing(pkg: string, version: string): (e: unknown) => never {
  return (e) => {
    throw new Error(`${pkg}@${version} is required for this helper (install it beside @varada/sdk): ${String(e)}`);
  };
}

/** Loads `@noir-lang/noir_js` once (dynamic import). */
export function loadNoirJs(): Promise<NoirJs> {
  noirJs ??= import("@noir-lang/noir_js").catch(missing("@noir-lang/noir_js", "1.0.0-beta.20"));
  return noirJs;
}

/** Loads `@aztec/bb.js` once (dynamic import). */
export function loadBbJs(): Promise<BbJs> {
  bbJs ??= import("@aztec/bb.js").catch(missing("@aztec/bb.js", "5.0.0-nightly.20260324"));
  return bbJs;
}

type InputMap = Parameters<InstanceType<NoirJs["Noir"]>["execute"]>[0];

export interface CircuitExecution {
  /** Gzipped witness, as `bb prove -w` and bb.js take it. */
  witness: Uint8Array;
  returnValue: unknown;
}

/** Executes a circuit (witness generation only, no proof). Throws when a constraint fails. */
export async function executeCircuit(circuit: NoirCompiledCircuit, inputs: Record<string, unknown>): Promise<CircuitExecution> {
  const { Noir } = await loadNoirJs();
  const noir = new Noir(circuit as ConstructorParameters<NoirJs["Noir"]>[0]);
  const { witness, returnValue } = await noir.execute(inputs as InputMap);
  return { witness, returnValue };
}

/**
 * Builds a ballot by executing the ballot circuit (design 9.2 step 3), and checks it equals the
 * pure TS `encryptBallot` for the same `e`. The circuit also enforces `choice < optionCount`.
 */
export async function buildBallotWithCircuit(
  circuit: NoirCompiledCircuit,
  p: EncryptBallotParams,
): Promise<NoirBallot & { witness: Uint8Array }> {
  const e = p.e ?? randomScalar();
  const { witness, returnValue } = await executeCircuit(circuit, ballotCircuitInputs({ ...p, e }));
  const [ex, ey, c] = (returnValue as string[]).map((v) => BigInt(v));
  const ts = encryptBallot({ ...p, e });
  if (ex !== ts.ex || ey !== ts.ey || c !== ts.c) throw new Error("ballot circuit and TS encryption disagree");
  return { ex: ex!, ey: ey!, c: c!, bytes: encodeNoirBallot({ ex: ex!, ey: ey!, c: c! }), e, witness };
}

/** Executes one tally batch; returns the witness and the circuit's outputs. */
export async function executeTallyCircuit(
  circuit: NoirCompiledCircuit,
  inputs: TallyCircuitInputs,
): Promise<{ witness: Uint8Array; output: TallyBatchOutput }> {
  const { witness, returnValue } = await executeCircuit(circuit, inputs);
  const [chainOut, stateOut, counts, winner] = returnValue as [string, string, string[], string];
  const countsOut = counts.map((v) => BigInt(v));
  if (countsOut.length !== NOIR_MAX_OPTIONS) throw new Error("unexpected tally return shape");
  return { witness, output: { chainOut: BigInt(chainOut), stateOut: BigInt(stateOut), countsOut, winner: Number(BigInt(winner)) } };
}

export interface NoirProof {
  /** Proof bytes as the Solidity verifier takes them. */
  proof: Hex;
  /** Public inputs, 32-byte words. */
  publicInputs: Hex[];
}

export interface BbJsProver {
  /** UltraHonk proof with the EVM target (ZK, keccak transcript): what the deployed verifier checks. */
  prove(witness: Uint8Array): Promise<NoirProof>;
  verify(proof: NoirProof): Promise<boolean>;
  destroy(): Promise<void>;
}

const toWordHex = (v: string): Hex => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
const fromHex = (h: Hex): Uint8Array => {
  const out = new Uint8Array((h.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
};

/** A bb.js (WASM) prover for one circuit. `threads` defaults to bb.js's own choice. */
export async function createBbJsProver(circuit: NoirCompiledCircuit, opts: { threads?: number } = {}): Promise<BbJsProver> {
  const { Barretenberg, UltraHonkBackend } = await loadBbJs();
  const api = await Barretenberg.new(opts.threads ? { threads: opts.threads } : {});
  const backend = new UltraHonkBackend(circuit.bytecode, api);
  const target = { verifierTarget: "evm" as const };
  return {
    async prove(witness) {
      const p = await backend.generateProof(witness, target);
      return { proof: bytesToHex(p.proof), publicInputs: p.publicInputs.map(toWordHex) };
    },
    async verify(p) {
      return backend.verifyProof({ proof: fromHex(p.proof), publicInputs: p.publicInputs }, target);
    },
    async destroy() {
      await api.destroy();
    },
  };
}

/** One-shot bb.js proof (creates and destroys a backend). */
export async function proveWithBbJs(circuit: NoirCompiledCircuit, witness: Uint8Array, opts: { threads?: number } = {}): Promise<NoirProof> {
  const prover = await createBbJsProver(circuit, opts);
  try {
    return await prover.prove(witness);
  } finally {
    await prover.destroy();
  }
}
