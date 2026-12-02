/**
 * Builds one NoirVotingScheme ballot (docs/design/noir-voting-scheme.md 9.2, steps 3-4): draws the
 * ephemeral scalar `e` (crypto.getRandomValues, reduced mod the Grumpkin order), executes the
 * shipped ballot circuit with noir_js, which returns `(ex, ey, c)` and enforces
 * `choice < optionCount`, and checks the result equals the SDK's TypeScript encryption. The
 * contract takes only those 96 bytes.
 *
 * Optionally it also proves the ballot circuit with bb.js (UltraHonk, EVM target) and verifies the
 * proof. That proof is a local self-check of the build: the scheme never asks for it and it never
 * leaves the browser. bb.js would otherwise download a 2^20-point CRS (64 MB) from Aztec's CDN, so
 * the SRS is the 8,193-point slice of the same Ignition CRS this site serves itself
 * (`public/noir/`), installed before bb.js asks for one.
 *
 * Runs in the ballot Web Worker (`ballot.worker.ts`) and, for tests, in Node. Nothing is persisted
 * and `e` never leaves this function.
 */
import type { Address, Hex } from "viem";
import type { GrumpkinPoint, NoirCompiledCircuit } from "@varada/sdk/noir";

export interface NoirBallotJob {
  /** The poll's pinned decryptor key. */
  pk: GrumpkinPoint;
  pollId: bigint;
  voter: Address;
  optionCount: number;
  choice: number;
  /** Also prove and verify the ballot circuit (local self-check). */
  prove: boolean;
}

/** A slice of the BN254 CRS for the ballot circuit's prover. */
export interface NoirSrs {
  /** `points` G1 points, 64 bytes each. */
  g1: Uint8Array;
  /** The G2 point, 128 bytes. */
  g2: Uint8Array;
  points: number;
}

export { BALLOT_SRS_POINTS } from "./ballot-protocol";

export interface NoirBallotTimings {
  /** Witness generation (noir_js), circuit WASM load excluded. */
  executeMs: number;
  /** bb.js start-up (WASM, SRS) and proof. */
  proveMs?: number;
  verifyMs?: number;
}

export type NoirProofCheck = { ok: true; proofBytes: number } | { ok: false; error: string };

export interface NoirBallotResult {
  /** `abi.encode(ex, ey, c)`: the `castBallot` argument. */
  bytes: Hex;
  ex: bigint;
  ey: bigint;
  c: bigint;
  timings: NoirBallotTimings;
  /** Present when the job asked for a proof. A failure to run the prover is reported, not thrown. */
  proof?: NoirProofCheck;
}

export interface NoirBallotAssets {
  circuit: NoirCompiledCircuit;
  /** Required when the job asks for a proof. */
  srs?: () => Promise<NoirSrs>;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

let srsPatched: NoirSrs | undefined;

/**
 * bb.js's `Barretenberg.new` loads a 2^20-point CRS from the network (`initSRSChonk`). Replace that
 * step, for this realm (the worker), with the bundled slice.
 */
function installSrs(bb: { Barretenberg: { prototype: object } }, srs: NoirSrs): void {
  srsPatched = srs;
  const proto = bb.Barretenberg.prototype as { initSRSChonk?: unknown; __varadaSrs?: boolean };
  if (proto.__varadaSrs) return;
  proto.__varadaSrs = true;
  proto.initSRSChonk = async function (this: {
    srsInitSrs(a: { pointsBuf: Uint8Array; numPoints: number; g2Point: Uint8Array }): Promise<unknown>;
  }) {
    const s = srsPatched!;
    await this.srsInitSrs({ pointsBuf: s.g1, numPoints: s.points, g2Point: s.g2 });
  };
}

async function proveAndVerify(circuit: NoirCompiledCircuit, witness: Uint8Array, srs: NoirSrs): Promise<{ proofBytes: number; verified: boolean; proveMs: number; verifyMs: number }> {
  const { loadBbJs } = await import("@varada/sdk/noir/prover");
  const bb = await loadBbJs();
  installSrs(bb, srs);
  const t0 = now();
  // Single-threaded WASM in this thread: a static gateway gives no SharedArrayBuffer, and the
  // caller is already a worker.
  const api = await bb.Barretenberg.new({ backend: bb.BackendType.Wasm, threads: 1 });
  try {
    const backend = new bb.UltraHonkBackend(circuit.bytecode, api);
    const target = { verifierTarget: "evm" as const };
    const proof = await backend.generateProof(witness, target);
    const t1 = now();
    const verified = await backend.verifyProof(proof, target);
    return { proofBytes: proof.proof.length, verified, proveMs: Math.round(t1 - t0), verifyMs: Math.round(now() - t1) };
  } finally {
    await api.destroy();
  }
}

export async function buildNoirBallot(job: NoirBallotJob, assets: NoirBallotAssets): Promise<NoirBallotResult> {
  const { buildBallotWithCircuit } = await import("@varada/sdk/noir/prover");
  const t0 = now();
  // `e` is drawn inside (SDK randomScalar: 48 random bytes reduced mod the Grumpkin order).
  const ballot = await buildBallotWithCircuit(assets.circuit, {
    pk: job.pk,
    pollId: job.pollId,
    voter: job.voter,
    optionCount: job.optionCount,
    choice: job.choice,
  });
  const timings: NoirBallotTimings = { executeMs: Math.round(now() - t0) };
  const result: NoirBallotResult = { bytes: ballot.bytes, ex: ballot.ex, ey: ballot.ey, c: ballot.c, timings };
  if (!job.prove) return result;
  if (!assets.srs) {
    result.proof = { ok: false, error: "no SRS for the ballot prover" };
    return result;
  }
  let check: Awaited<ReturnType<typeof proveAndVerify>>;
  try {
    check = await proveAndVerify(assets.circuit, ballot.witness, await assets.srs());
  } catch (e) {
    // The proof is a self-check only (the circuit execution above already validated the ballot), so
    // a prover that cannot start (memory, WASM) does not block the vote.
    result.proof = { ok: false, error: e instanceof Error ? e.message : String(e) };
    return result;
  }
  timings.proveMs = check.proveMs;
  timings.verifyMs = check.verifyMs;
  // A proof that does not verify means the build itself is inconsistent: never send that ballot.
  if (!check.verified) throw new Error("The ballot proof did not verify; the ballot was not sent");
  result.proof = { ok: true, proofBytes: check.proofBytes };
  return result;
}
