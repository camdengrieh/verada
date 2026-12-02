// Prototype client of the Noir voting scheme (docs/design/noir-voting-scheme.md, design C).
// - Voter side: buildBallot() executes circuits/voting/ballot with noir_js (no proof) and returns
//   the 96-byte ballot `abi.encode(uint256 ex, uint256 ey, uint256 c)` for castBallot.
// - Keeper side: tallyInputs() lays out one batch of the tally circuit; proveTally() proves it
//   with the native bb CLI or with bb.js.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Noir } from "@noir-lang/noir_js";
import { encodeAbiParameters, keccak256 } from "viem";

const here = dirname(fileURLToPath(import.meta.url));
export const TARGET = join(here, "..", "target");

/** BN254 scalar field = Grumpkin base field. */
export const R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
/** Grumpkin group order = BN254 base field. */
export const GRUMPKIN_ORDER = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;
export const G = { x: 1n, y: 17631683881184975370165255887551781615748388533673675138860n };
export const MAX_OPTIONS = 32;
export const NO_WINNER = 255;
export const BATCH = 32;

const mod = (a, m = R) => ((a % m) + m) % m;
function inv(a) {
  let [t, nt, r, nr] = [0n, 1n, R, mod(a)];
  while (nr) {
    const q = r / nr;
    [t, nt] = [nt, t - q * nt];
    [r, nr] = [nr, r - q * nr];
  }
  return mod(t);
}
function add(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null;
    const l = mod(3n * p.x * p.x * inv(2n * p.y));
    const x = mod(l * l - 2n * p.x);
    return { x, y: mod(l * (p.x - x) - p.y) };
  }
  const l = mod((q.y - p.y) * inv(q.x - p.x));
  const x = mod(l * l - p.x - q.x);
  return { x, y: mod(l * (p.x - x) - p.y) };
}
/** Grumpkin scalar multiplication (BigInt, double-and-add). */
export function mul(k, p = G) {
  let acc = null;
  let d = p;
  for (let s = mod(k, GRUMPKIN_ORDER); s > 0n; s >>= 1n) {
    if (s & 1n) acc = add(acc, d);
    d = add(d, d);
  }
  return acc;
}
export const onCurve = (p) => mod(p.y * p.y) === mod(p.x * p.x * p.x - 17n);
export const randomScalar = () => mod(BigInt("0x" + randomBytes(48).toString("hex")), GRUMPKIN_ORDER - 1n) + 1n;
const lo = (s) => s & ((1n << 128n) - 1n);
const hi = (s) => s >> 128n;
const hex = (v) => "0x" + BigInt(v).toString(16);

/** `NoirVotingScheme.pollId`: keccak256(abi.encode(chainid, scheme, governor, token, scope)) mod r. */
export function pollId({ chainId, scheme, governor, token, scope }) {
  const h = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [BigInt(chainId), scheme, governor, token, BigInt(scope)],
    ),
  );
  return mod(BigInt(h));
}

let ballotProgram;
export function loadCircuit(name) {
  return JSON.parse(readFileSync(join(TARGET, `${name}.json`), "utf8"));
}

/**
 * Voter side: the ballot fields for `choice`, by executing the ballot program (no proof).
 * `e` defaults to a fresh random scalar; returns { ex, ey, c, bytes }.
 */
export async function buildBallot({ pk, poll, voter, optionCount, choice, e = randomScalar() }) {
  ballotProgram ??= new Noir(loadCircuit("ballot"));
  const { returnValue } = await ballotProgram.execute({
    poll_id: hex(poll),
    voter: hex(BigInt(voter)),
    pk_x: hex(pk.x),
    pk_y: hex(pk.y),
    option_count: optionCount,
    e_lo: hex(lo(e)),
    e_hi: hex(hi(e)),
    choice,
  });
  const [ex, ey, c] = returnValue.map((v) => BigInt(v));
  const bytes = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [ex, ey, c]);
  return { ex, ey, c, bytes };
}

/** A copied ballot: same ciphertext, sent by someone else (the attack the voter binding stops). */
export const fieldsOf = (b) => ({ ex: b.ex, ey: b.ey, c: b.c });

/**
 * Inputs of one tally batch. `ballots` are { voter, weight, ex, ey, c } in chain order (the
 * whole batch); `prev` is { counts, valid } of the previous batches (absent for the first).
 */
export function tallyInputs({ poll, pk, sk, optionCount, outcome = false, minCounted = 0n, minWeight = 0n, minBallots = 0, chainIn, stateIn = 0n, finalize, ballots, prev }) {
  if (ballots.length > BATCH) throw new Error("batch too large");
  const pad = { voter: "0x0", weight: "0", ex: hex(G.x), ey: hex(G.y), c: "0x0" };
  const slots = ballots.map((b) => ({ voter: hex(BigInt(b.voter)), weight: BigInt(b.weight).toString(), ex: hex(b.ex), ey: hex(b.ey), c: hex(b.c) }));
  while (slots.length < BATCH) slots.push(pad);
  return {
    poll_id: hex(poll),
    pk_x: hex(pk.x),
    pk_y: hex(pk.y),
    option_count: optionCount,
    outcome,
    min_counted: BigInt(minCounted).toString(),
    min_weight: BigInt(minWeight).toString(),
    min_ballots: minBallots,
    chain_in: hex(chainIn),
    count: ballots.length,
    state_in: hex(stateIn),
    finalize,
    sk_lo: hex(lo(sk)),
    sk_hi: hex(hi(sk)),
    ballots: slots,
    counts_in: (prev?.counts ?? Array(MAX_OPTIONS).fill(0n)).map((v) => BigInt(v).toString()),
    valid_in: prev?.valid ?? 0,
  };
}

let tallyProgram;
/** Executes the tally circuit: returns { witness, chainOut, stateOut, counts, winner, ms }. */
export async function executeTally(inputs) {
  tallyProgram ??= new Noir(loadCircuit("tally"));
  const t0 = performance.now();
  const { witness, returnValue } = await tallyProgram.execute(inputs);
  const [chainOut, stateOut, counts, winner] = returnValue;
  return {
    witness,
    chainOut: BigInt(chainOut),
    stateOut: BigInt(stateOut),
    counts: counts.map((v) => BigInt(v)),
    winner: Number(BigInt(winner)),
    ms: performance.now() - t0,
  };
}

/** Native bb proof (`-t evm`, ZK + keccak transcript). Returns { proof, publicInputs, ms }. */
export function proveNative(circuitName, witness, { bb = process.env.BB ?? `${process.env.HOME}/.bb/bb` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "varada-noir-"));
  const w = join(dir, "witness.gz");
  writeFileSync(w, witness);
  const t0 = performance.now();
  execFileSync(bb, ["prove", "-b", join(TARGET, `${circuitName}.json`), "-w", w, "-o", dir, "-t", "evm", "--write_vk"], { stdio: "pipe" });
  const ms = performance.now() - t0;
  const proof = readFileSync(join(dir, "proof"));
  const pi = readFileSync(join(dir, "public_inputs"));
  const publicInputs = [];
  for (let i = 0; i < pi.length; i += 32) publicInputs.push("0x" + pi.subarray(i, i + 32).toString("hex"));
  return { proof: "0x" + proof.toString("hex"), publicInputs, ms, dir };
}
