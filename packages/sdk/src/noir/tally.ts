// Keeper side of NoirVotingScheme (docs/design/noir-voting-scheme.md, section 9.3): decrypt the
// recorded ballots, split them into the deployed circuit's batches of B, lay out the tally
// circuit's inputs, and predict its outputs and the contract's public inputs so the keeper can
// check both before it submits anything. Pure TypeScript; proving is in `./prover.ts`.
import type { Hex } from "viem";
import { splitScalar, toFieldHex, toWord } from "./field.js";
import { GRUMPKIN_G, type GrumpkinPoint } from "./grumpkin.js";
import {
  NOIR_BATCH_SIZE,
  NOIR_MAX_OPTIONS,
  NOIR_NO_WINNER,
  decryptChoice,
  noirChainStep,
  publicKeyOf,
  stateCommitment,
  stateSalt,
  type RecordedBallot,
} from "./ballot.js";

/** A poll's tally parameters, as the scheme holds them once the poll is closed. */
export interface NoirTallyParams {
  pollId: bigint;
  /** The poll's pinned key (`keys(keyId)`). */
  pk: GrumpkinPoint;
  optionCount: number;
  /** True for an outcome poll (`requestOutcome`): only the winner is revealed. */
  outcome: boolean;
  /** `minCountedWeightOf(governor)` when the poll opened (0: no counting). */
  minCounted: bigint;
  /** Outcome polls: the `minWeight` of `OutcomeRequested`. */
  minWeight: bigint;
  /** Outcome polls: the effective quorum (`effectiveMinBallots`). */
  minBallots: number;
}

/**
 * The `min_ballots` the scheme passes to the circuit: the requested quorum only when counting is
 * on (`minCounted != 0`) and it exceeds 1, else 0 (`NoirVotingScheme._requestOutcome`).
 */
export function effectiveMinBallots(minCounted: bigint, requested: number): number {
  return minCounted !== 0n && requested > 1 ? requested : 0;
}

/** `lib::winner_of`: strict running argmax from 0 (ties to the lowest index), then the quorum. */
export function noirWinnerOf(
  counts: readonly bigint[],
  optionCount: number,
  valid: number,
  minWeight: bigint,
  minBallots: number,
): number {
  let best = 0n;
  let index = NOIR_NO_WINNER;
  for (let i = 0; i < optionCount; i++) {
    const c = counts[i] ?? 0n;
    if (c > best) {
      best = c;
      index = i;
    }
  }
  return best >= minWeight && valid >= minBallots ? index : NOIR_NO_WINNER;
}

export interface TallyCircuitBallot {
  voter: string;
  weight: string;
  ex: string;
  ey: string;
  c: string;
}

/** Inputs of `circuits/voting/tally` (`main`), in noir_js form. */
export interface TallyCircuitInputs {
  poll_id: string;
  pk_x: string;
  pk_y: string;
  option_count: number;
  outcome: boolean;
  min_counted: string;
  min_weight: string;
  min_ballots: number;
  chain_in: string;
  count: number;
  state_in: string;
  finalize: boolean;
  sk_lo: string;
  sk_hi: string;
  ballots: TallyCircuitBallot[];
  counts_in: string[];
  valid_in: number;
  [key: string]: unknown;
}

/** A padding slot: never hashed or counted, but on the curve. */
const PAD_BALLOT: TallyCircuitBallot = { voter: "0x0", weight: "0", ex: toFieldHex(GRUMPKIN_G.x), ey: toFieldHex(GRUMPKIN_G.y), c: "0x0" };

export interface TallyBatchInput {
  params: NoirTallyParams;
  sk: bigint;
  /** Ballots of this batch, in chain order (at most `batchSize`). */
  ballots: readonly RecordedBallot[];
  chainIn: bigint;
  /** 0 for a poll's first batch. */
  stateIn: bigint;
  finalize: boolean;
  /** Running counts (length 32) and valid count of the batches before (absent for the first). */
  prev?: { counts: readonly bigint[]; valid: number };
  /** The circuit's `B` (default `NOIR_BATCH_SIZE`, the deployed circuit). */
  batchSize?: number;
}

/** Lays out one tally batch exactly as the circuit takes it (port of the prototype's `tallyInputs`). */
export function tallyCircuitInputs(t: TallyBatchInput): TallyCircuitInputs {
  const B = t.batchSize ?? NOIR_BATCH_SIZE;
  if (t.ballots.length > B) throw new RangeError(`batch has ${t.ballots.length} ballots, more than ${B}`);
  const { lo, hi } = splitScalar(t.sk);
  const slots = t.ballots.map<TallyCircuitBallot>((b) => ({
    voter: toFieldHex(BigInt(b.voter)),
    weight: BigInt(b.weight).toString(),
    ex: toFieldHex(b.ex),
    ey: toFieldHex(b.ey),
    c: toFieldHex(b.c),
  }));
  while (slots.length < B) slots.push(PAD_BALLOT);
  const counts = t.prev?.counts ?? new Array<bigint>(NOIR_MAX_OPTIONS).fill(0n);
  if (counts.length !== NOIR_MAX_OPTIONS) throw new RangeError(`prev.counts must have ${NOIR_MAX_OPTIONS} entries`);
  return {
    poll_id: toFieldHex(t.params.pollId),
    pk_x: toFieldHex(t.params.pk.x),
    pk_y: toFieldHex(t.params.pk.y),
    option_count: t.params.optionCount,
    outcome: t.params.outcome,
    min_counted: t.params.minCounted.toString(),
    min_weight: t.params.minWeight.toString(),
    min_ballots: t.params.minBallots,
    chain_in: toFieldHex(t.chainIn),
    count: t.ballots.length,
    state_in: toFieldHex(t.stateIn),
    finalize: t.finalize,
    sk_lo: toFieldHex(lo),
    sk_hi: toFieldHex(hi),
    ballots: slots,
    counts_in: counts.map((v) => v.toString()),
    valid_in: t.prev?.valid ?? 0,
  };
}

/** What the tally circuit returns for a batch: `(chain_out, state_out, counts_out[32], winner)`. */
export interface TallyBatchOutput {
  chainOut: bigint;
  stateOut: bigint;
  /** All 32 entries; zero unless revealed (final batch of a tally poll). */
  countsOut: bigint[];
  winner: number;
}

/**
 * The tally circuit's public inputs for a batch, in `NoirVotingScheme._publicInputs` order (47
 * words): poll_id, pk_x, pk_y, option_count, outcome, min_counted, min_weight, min_ballots,
 * chain_in, count, state_in, finalize | chain_out, state_out, counts_out[32], winner.
 */
export function tallyPublicInputs(
  params: NoirTallyParams,
  batch: { chainIn: bigint; count: number; stateIn: bigint; finalize: boolean },
  out: TallyBatchOutput,
): Hex[] {
  const pi: Hex[] = [
    toWord(params.pollId),
    toWord(params.pk.x),
    toWord(params.pk.y),
    toWord(params.optionCount),
    toWord(params.outcome ? 1 : 0),
    toWord(params.minCounted),
    toWord(params.minWeight),
    toWord(params.minBallots),
    toWord(batch.chainIn),
    toWord(batch.count),
    toWord(batch.stateIn),
    toWord(batch.finalize ? 1 : 0),
    toWord(out.chainOut),
    toWord(out.stateOut),
    ...out.countsOut.map((c) => toWord(c)),
    toWord(out.winner),
  ];
  if (pi.length !== 47) throw new Error("public inputs must be 47 words");
  return pi;
}

export interface NoirTallyBatchPlan {
  /** 0-based batch index; ballots `[start, start + ballots.length)`. */
  index: number;
  start: number;
  ballots: RecordedBallot[];
  finalize: boolean;
  chainIn: bigint;
  stateIn: bigint;
  /** Running counts and valid count before this batch. */
  prev: { counts: bigint[]; valid: number };
  /** Predicted circuit outputs (the circuit re-derives them; compare after executing). */
  output: TallyBatchOutput;
  inputs: TallyCircuitInputs;
  /** Predicted public inputs; equal to what the contract builds for `submitBatch` / the final submit. */
  publicInputs: Hex[];
}

export interface NoirTallyPlan {
  batches: NoirTallyBatchPlan[];
  /** Decrypted option per ballot (`null`: counts as nothing), in chain order. */
  choices: (number | null)[];
  /** Final per-option counts (length `optionCount`), whatever the poll reveals. */
  counts: bigint[];
  /** Counted in-range ballots (weight at least `minCounted`). */
  valid: number;
  /** Final winner (outcome polls; `NO_WINNER` for tally polls). */
  winner: number;
  /** Chain head after every ballot; must equal `tallyCursor(...).chainHead`. */
  chainHead: bigint;
  /** What to submit last: `submitTally(abi.encode(counts))` or `submitOutcome(abi.encode(winner))`. */
  final: { kind: "tally"; counts: bigint[] } | { kind: "outcome"; winner: number };
}

export interface PlanNoirTallyInput {
  params: NoirTallyParams;
  sk: bigint;
  /** Every recorded ballot of the poll, index 0 first (from `BallotCast` + `BallotCiphertext`). */
  ballots: readonly RecordedBallot[];
  /** Ballots already proven on chain (`tallyCursor(...).processed`, a multiple of B). */
  processed?: number;
  /** On-chain `tallyCursor` values to check against (recommended). */
  expect?: { chainIn?: bigint; stateIn?: bigint; chainHead?: bigint; ballots?: number };
  batchSize?: number;
}

/**
 * Decrypts every ballot, splits the unproven ones into batches of B (every batch but the last is
 * full, so it ends at the contract's checkpoint) and returns, per batch, the circuit inputs and the
 * predicted outputs and public inputs. Throws when the ballots do not rebuild the on-chain chain,
 * state or count, or when `sk` is not the poll key's secret.
 */
export function planNoirTally(input: PlanNoirTallyInput): NoirTallyPlan {
  const { params, sk } = input;
  const B = input.batchSize ?? NOIR_BATCH_SIZE;
  const processed = input.processed ?? 0;
  const all = input.ballots;
  if (params.optionCount < 2 || params.optionCount > NOIR_MAX_OPTIONS) throw new RangeError("optionCount out of range");
  const pk = publicKeyOf(sk);
  if (pk.x !== params.pk.x || pk.y !== params.pk.y) throw new Error("sk is not the secret of the poll's key");
  if (processed % B !== 0 || processed > all.length) throw new Error(`processed ${processed} is not a batch boundary`);
  if (input.expect?.ballots !== undefined && input.expect.ballots !== all.length) {
    throw new Error(`have ${all.length} ballots, chain recorded ${input.expect.ballots}`);
  }
  if (all.length === 0) throw new Error("a poll with no ballots needs no tally proof");

  const salt = stateSalt(sk, params.pollId);
  const counts = new Array<bigint>(NOIR_MAX_OPTIONS).fill(0n);
  const choices: (number | null)[] = [];
  let valid = 0;
  let chain = params.pollId;
  let state = 0n;
  const batches: NoirTallyBatchPlan[] = [];

  for (let start = 0; start < all.length; start += B) {
    const slice = all.slice(start, start + B);
    const finalize = start + B >= all.length;
    const chainIn = chain;
    const stateIn = state;
    const prev = { counts: [...counts], valid };
    for (const b of slice) {
      const choice = decryptChoice(sk, b, params.pollId, params.optionCount);
      choices.push(choice);
      chain = noirChainStep(chain, b);
      if (choice !== null) {
        counts[choice] = counts[choice]! + BigInt(b.weight);
        if (BigInt(b.weight) >= params.minCounted) valid += 1;
      }
    }
    let output: TallyBatchOutput;
    if (!finalize) {
      state = stateCommitment(counts, valid, salt);
      output = { chainOut: chain, stateOut: state, countsOut: new Array<bigint>(NOIR_MAX_OPTIONS).fill(0n), winner: NOIR_NO_WINNER };
    } else if (params.outcome) {
      const w = noirWinnerOf(counts, params.optionCount, valid, params.minWeight, params.minBallots);
      output = { chainOut: chain, stateOut: 0n, countsOut: new Array<bigint>(NOIR_MAX_OPTIONS).fill(0n), winner: w };
    } else {
      output = { chainOut: chain, stateOut: 0n, countsOut: [...counts], winner: NOIR_NO_WINNER };
    }
    if (start === processed) {
      if (input.expect?.chainIn !== undefined && input.expect.chainIn !== chainIn) throw new Error("chainIn does not match the chain");
      if (input.expect?.stateIn !== undefined && input.expect.stateIn !== stateIn) throw new Error("stateIn does not match the chain");
    }
    if (start >= processed) {
      const batch = { chainIn, count: slice.length, stateIn, finalize };
      batches.push({
        index: start / B,
        start,
        ballots: [...slice],
        finalize,
        chainIn,
        stateIn,
        prev,
        output,
        inputs: tallyCircuitInputs({ params, sk, ballots: slice, chainIn, stateIn, finalize, prev: start === 0 ? undefined : prev, batchSize: B }),
        publicInputs: tallyPublicInputs(params, batch, output),
      });
    }
  }
  if (input.expect?.chainHead !== undefined && input.expect.chainHead !== chain) throw new Error("ballots do not rebuild the chain head");

  const finalCounts = counts.slice(0, params.optionCount);
  const winner = params.outcome ? batches[batches.length - 1]?.output.winner ?? NOIR_NO_WINNER : NOIR_NO_WINNER;
  return {
    batches,
    choices,
    counts: finalCounts,
    valid,
    winner,
    chainHead: chain,
    final: params.outcome ? { kind: "outcome", winner } : { kind: "tally", counts: finalCounts },
  };
}
