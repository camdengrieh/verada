import type { Context, Event } from "ponder:registry";
import { ballot, ballotLog, poll } from "ponder:schema";

type Hex = `0x${string}`;

/**
 * Events both schemes emit with the same signature (`IVotingScheme` / `IOutcomeVotingScheme`), so
 * one handler serves the chain's scheme whichever it is: Zama on Ethereum, Noir on Base.
 */
type Shared = "PollOpened" | "BallotCast" | "TallyRequested" | "TallySubmitted" | "OutcomeRequested" | "OutcomeSubmitted";
type SchemeEvent<N extends Shared> = Event<`ZamaVotingScheme:${N}`> | Event<`NoirVotingScheme:${N}`>;
type SchemeContext<N extends Shared> = Context<`ZamaVotingScheme:${N}`> | Context<`NoirVotingScheme:${N}`>;
type Args<N extends Shared> = { event: SchemeEvent<N>; context: SchemeContext<N> };

/** Ponder's Noir-only events, taken whole. */
type NoirArgs<N extends "BallotCiphertext" | "TallyBatchSubmitted" | "BallotCast"> = {
  event: Event<`NoirVotingScheme:${N}`>;
  context: Context<`NoirVotingScheme:${N}`>;
};

const key = (a: { governor: Hex; token: Hex; scope: bigint }) => ({
  governor: a.governor,
  token: a.token,
  scope: a.scope,
});

const logId = (txHash: Hex, logIndex: number) => `${txHash.toLowerCase()}:${logIndex}`;

export async function onPollOpened({ event, context }: Args<"PollOpened">) {
  const { optionCount } = event.args;
  await context.db
    .insert(poll)
    .values({
      ...key(event.args),
      scheme: event.log.address,
      optionCount,
      opened: true,
      closed: false,
      isFinal: false,
      ballotCount: 0,
      counts: null,
      openedAt: event.block.timestamp,
      closedAt: null,
      finalAt: null,
      outcomeOnly: false,
      minWeight: null,
      winner: null,
      processed: 0,
    })
    .onConflictDoNothing();
}

/** Returns whether the ballot was new. */
async function recordBallot({ event, context }: Args<"BallotCast">): Promise<boolean> {
  const { voter, weight, ballotRef } = event.args;
  const k = key(event.args);
  if (await context.db.find(ballot, { ballotRef })) return false;
  await context.db.insert(ballot).values({
    ...k,
    ballotRef,
    voter,
    weight,
    castAt: event.block.timestamp,
    txHash: event.transaction.hash,
    ballotIndex: null,
    ex: null,
    ey: null,
    c: null,
  });
  const row = await context.db.find(poll, k);
  if (row) await context.db.update(poll, k).set({ ballotCount: row.ballotCount + 1 });
  return true;
}

export async function onBallotCast(args: Args<"BallotCast">) {
  await recordBallot(args);
}

/**
 * Noir `BallotCast`: also remembers the log position, so the `BallotCiphertext` the scheme emits
 * right after it (same transaction, next log) finds its ballot.
 */
export async function onNoirBallotCast(args: NoirArgs<"BallotCast">) {
  if (!(await recordBallot(args))) return;
  const { event, context } = args;
  await context.db
    .insert(ballotLog)
    .values({ id: logId(event.transaction.hash, event.log.logIndex), ballotRef: event.args.ballotRef })
    .onConflictDoNothing();
}

/** Noir `BallotCiphertext`: the ballot's chain index and encrypted choice. */
export async function onBallotCiphertext({ event, context }: NoirArgs<"BallotCiphertext">) {
  const link = await context.db.find(ballotLog, { id: logId(event.transaction.hash, event.log.logIndex - 1) });
  if (!link) return;
  const { index, ex, ey, c } = event.args;
  await context.db.update(ballot, { ballotRef: link.ballotRef as Hex }).set({ ballotIndex: Number(index), ex, ey, c });
}

export async function onTallyRequested({ event, context }: Args<"TallyRequested">) {
  const k = key(event.args);
  if (!(await context.db.find(poll, k))) return;
  await context.db.update(poll, k).set({ closed: true, closedAt: event.block.timestamp });
}

export async function onTallySubmitted({ event, context }: Args<"TallySubmitted">) {
  const k = key(event.args);
  if (!(await context.db.find(poll, k))) return;
  await context.db.update(poll, k).set({
    isFinal: true,
    counts: [...event.args.counts],
    finalAt: event.block.timestamp,
  });
}

/** An outcome-only close: the poll is closed and will reveal only its winner. */
export async function onOutcomeRequested({ event, context }: Args<"OutcomeRequested">) {
  const k = key(event.args);
  if (!(await context.db.find(poll, k))) return;
  await context.db
    .update(poll, k)
    .set({ closed: true, closedAt: event.block.timestamp, outcomeOnly: true, minWeight: event.args.minWeight });
}

export async function onOutcomeSubmitted({ event, context }: Args<"OutcomeSubmitted">) {
  const k = key(event.args);
  if (!(await context.db.find(poll, k))) return;
  await context.db.update(poll, k).set({ isFinal: true, winner: event.args.winner, finalAt: event.block.timestamp });
}

/** Noir tally progress: `processed` ballots are proven (a multiple of the 32-ballot batch). */
export async function onTallyBatchSubmitted({ event, context }: NoirArgs<"TallyBatchSubmitted">) {
  const k = key(event.args);
  if (!(await context.db.find(poll, k))) return;
  await context.db.update(poll, k).set({ processed: event.args.processed });
}
