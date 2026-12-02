// Voter side and shared formats of NoirVotingScheme (docs/design/noir-voting-scheme.md, design C,
// sections 3.1 and 9.1). Pure TypeScript: no WASM. Mirrors `circuits/voting/lib` exactly; the
// tests cross-check it against the circuit (noir_js), the contract fixtures and the nargo vectors.
import { decodeAbiParameters, encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { GRUMPKIN_ORDER, TWO_POW_64, isField, mod, splitScalar, toFieldHex } from "./field.js";
import { GRUMPKIN_G, isOnCurve, randomScalar, scalarMul, type GrumpkinPoint } from "./grumpkin.js";
import { compress3, sponge } from "./poseidon2.js";

/** `IVotingScheme.MAX_OPTIONS` (circuit `MAX_OPTIONS`). */
export const NOIR_MAX_OPTIONS = 32;
/** Winner of an outcome poll in which no option qualifies. */
export const NOIR_NO_WINNER = 255;
/** Ballots per tally proof: `NoirVotingScheme.BATCH_SIZE`, the deployed tally circuit's `B`. */
export const NOIR_BATCH_SIZE = 32;
/** `NoirVotingScheme.MAX_WEIGHT`. */
export const NOIR_MAX_WEIGHT = (1n << 40n) - 1n;
/** Public inputs of the tally circuit (`NoirVotingScheme.NUM_PUBLIC_INPUTS`). */
export const NOIR_TALLY_PUBLIC_INPUTS = 47;
/** Length of `abi.encode(uint256 ex, uint256 ey, uint256 c)`. */
export const NOIR_BALLOT_BYTES = 96;

/** Sponge domains of `circuits/voting/lib`. */
export const DOM_KEY = 1n;
export const DOM_STATE = 3n;
export const DOM_SALT = 5n;
export const CHAIN_CAP_1 = 2n * TWO_POW_64 + 3n;
export const CHAIN_CAP_2 = 4n * TWO_POW_64 + 3n;

/** A decryptor keypair. `sk` must stay secret (keeper only); tests generate throwaway ones. */
export interface NoirKeypair {
  sk: bigint;
  pk: GrumpkinPoint;
}

/** Fresh keypair (`sk` random below the Grumpkin order). For tests and key ceremonies. */
export function noirKeygen(sk: bigint = randomScalar()): NoirKeypair {
  if (sk <= 0n || sk >= GRUMPKIN_ORDER) throw new RangeError("sk must be in [1, order)");
  return { sk, pk: scalarMul(sk) };
}

export function publicKeyOf(sk: bigint): GrumpkinPoint {
  return noirKeygen(sk).pk;
}

export interface PollRef {
  chainId: number | bigint;
  /** NoirVotingScheme address. */
  scheme: Address;
  governor: Address;
  token: Address;
  scope: bigint | number;
}

/** `NoirVotingScheme.pollId`: `keccak256(abi.encode(chainid, scheme, governor, token, scope)) mod r`. */
export function noirPollId(p: PollRef): bigint {
  const h = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [BigInt(p.chainId), getAddress(p.scheme), getAddress(p.governor), getAddress(p.token), BigInt(p.scope)],
    ),
  );
  return mod(BigInt(h));
}

/** Voter address as the field element the circuits and chain use. */
export function voterField(voter: Address | bigint): bigint {
  return typeof voter === "bigint" ? voter : BigInt(getAddress(voter));
}

/** `lib::keystream(shared, poll_id, voter)`. */
export function keystream(shared: GrumpkinPoint, pollId: bigint, voter: Address | bigint): bigint {
  return sponge(DOM_KEY, [shared.x, shared.y, pollId, voterField(voter)]);
}

/** Ballot fields as `castBallot` takes them (and `BallotCiphertext` logs them). */
export interface NoirCiphertext {
  ex: bigint;
  ey: bigint;
  c: bigint;
}

export interface EncryptBallotParams {
  /** The poll's pinned decryptor key (`keys(tallyCursor(...).keyId)`). */
  pk: GrumpkinPoint;
  pollId: bigint;
  voter: Address | bigint;
  optionCount: number;
  choice: number;
  /** Ephemeral scalar; fresh random by default. Never reuse one. */
  e?: bigint;
}

export interface NoirBallot extends NoirCiphertext {
  /** `abi.encode(uint256 ex, uint256 ey, uint256 c)`, the `castBallot` argument. */
  bytes: Hex;
  /** The ephemeral scalar used (keep it secret; it decrypts the ballot). */
  e: bigint;
}

function checkChoice(optionCount: number, choice: number): void {
  if (!Number.isInteger(optionCount) || optionCount < 2 || optionCount > NOIR_MAX_OPTIONS) {
    throw new RangeError(`optionCount must be in [2, ${NOIR_MAX_OPTIONS}]`);
  }
  if (!Number.isInteger(choice) || choice < 0 || choice >= optionCount) {
    throw new RangeError(`choice must be in [0, ${optionCount})`);
  }
}

/**
 * Encrypts `choice` to `pk` in pure TypeScript: `E = e*G`, `S = e*PK`, `c = choice + k(S, poll,
 * voter)`. Equal to executing the ballot circuit with the same inputs (tested), so the browser may
 * use either.
 */
export function encryptBallot(p: EncryptBallotParams): NoirBallot {
  checkChoice(p.optionCount, p.choice);
  if (!isOnCurve(p.pk)) throw new RangeError("pk is not a Grumpkin point");
  const e = p.e ?? randomScalar();
  if (e <= 0n || e >= GRUMPKIN_ORDER) throw new RangeError("e must be in [1, order)");
  const eph = scalarMul(e, GRUMPKIN_G);
  const shared = scalarMul(e, p.pk);
  const c = mod(BigInt(p.choice) + keystream(shared, p.pollId, p.voter));
  return { ex: eph.x, ey: eph.y, c, bytes: encodeNoirBallot({ ex: eph.x, ey: eph.y, c }), e };
}

/** Inputs of `circuits/voting/ballot` (`main`), in noir_js form. */
export interface BallotCircuitInputs {
  poll_id: string;
  voter: string;
  pk_x: string;
  pk_y: string;
  option_count: number;
  e_lo: string;
  e_hi: string;
  choice: number;
  [key: string]: string | number;
}

/** The ballot circuit's inputs for `p` (pass the `e` of `encryptBallot` to reproduce its ballot). */
export function ballotCircuitInputs(p: EncryptBallotParams & { e: bigint }): BallotCircuitInputs {
  checkChoice(p.optionCount, p.choice);
  const { lo, hi } = splitScalar(p.e);
  return {
    poll_id: toFieldHex(p.pollId),
    voter: toFieldHex(voterField(p.voter)),
    pk_x: toFieldHex(p.pk.x),
    pk_y: toFieldHex(p.pk.y),
    option_count: p.optionCount,
    e_lo: toFieldHex(lo),
    e_hi: toFieldHex(hi),
    choice: p.choice,
  };
}

const BALLOT_ABI = [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }] as const;

export function encodeNoirBallot(b: NoirCiphertext): Hex {
  return encodeAbiParameters(BALLOT_ABI, [b.ex, b.ey, b.c]);
}

/** Decodes and checks a 96-byte ballot exactly as `castBallot` does (throws on what it rejects). */
export function decodeNoirBallot(bytes: Hex): NoirCiphertext {
  if ((bytes.length - 2) / 2 !== NOIR_BALLOT_BYTES) throw new Error("ballot must be 96 bytes");
  const [ex, ey, c] = decodeAbiParameters(BALLOT_ABI, bytes);
  if (!isField(c) || !isOnCurve({ x: ex, y: ey })) throw new Error("invalid ballot");
  return { ex, ey, c };
}

/** A ballot as the scheme recorded it (voter = `msg.sender`, weight = the governor's). */
export interface RecordedBallot extends NoirCiphertext {
  voter: Address;
  weight: bigint;
}

/**
 * Keeper side: the plaintext of a recorded ballot (`lib::decrypt`), any field element. Only
 * `0 .. optionCount-1` counts; anything else (copied, replayed, malformed) counts as nothing.
 */
export function decryptBallot(sk: bigint, b: NoirCiphertext & { voter: Address | bigint }, pollId: bigint): bigint {
  const shared = scalarMul(sk, { x: b.ex, y: b.ey });
  return mod(b.c - keystream(shared, pollId, b.voter));
}

/** The decrypted option when it is valid for the poll, else `null` (counts as nothing). */
export function decryptChoice(
  sk: bigint,
  b: NoirCiphertext & { voter: Address | bigint },
  pollId: bigint,
  optionCount: number,
): number | null {
  const m = decryptBallot(sk, b, pollId);
  return m < BigInt(optionCount) ? Number(m) : null;
}

/** One step of the poll's ballot hash chain (`lib::chain_step`, `NoirBallotChain.step`). */
export function noirChainStep(prev: bigint, b: RecordedBallot | (NoirCiphertext & { voter: Address | bigint; weight: bigint | number })): bigint {
  const weight = BigInt(b.weight);
  if (weight < 0n || weight >= TWO_POW_64) throw new RangeError("weight must be a u64");
  const vw = mod(voterField(b.voter) * TWO_POW_64 + weight);
  return compress3(compress3(prev, vw, b.ex, CHAIN_CAP_1), b.ey, b.c, CHAIN_CAP_2);
}

/** Chain value after `ballots`, starting from `from` (the poll id for a poll's first ballot). */
export function noirChainOf(from: bigint, ballots: readonly RecordedBallot[]): bigint {
  return ballots.reduce((h, b) => noirChainStep(h, b), from);
}

/** `lib::state_commitment(counts, valid, salt)`. */
export function stateCommitment(counts: readonly bigint[], valid: bigint | number, salt: bigint): bigint {
  if (counts.length !== NOIR_MAX_OPTIONS) throw new RangeError(`counts must have ${NOIR_MAX_OPTIONS} entries`);
  return sponge(DOM_STATE, [...counts, BigInt(valid), salt]);
}

/** The tally state salt: `sponge(DOM_SALT, [sk_lo, sk_hi, pollId])`. */
export function stateSalt(sk: bigint, pollId: bigint): bigint {
  const { lo, hi } = splitScalar(sk);
  return sponge(DOM_SALT, [lo, hi, pollId]);
}

