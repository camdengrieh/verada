// On-chain reads of NoirVotingScheme for the voter (pinned key + poll id, design 9.2 step 2) and
// the keeper (tally cursor + recorded ballots, design 9.3 steps 1-2).
import { getAddress, type Address, type PublicClient } from "viem";
import { noirVotingSchemeAbi } from "../abis/NoirVotingScheme.js";
import { isOnCurve, type GrumpkinPoint } from "./grumpkin.js";
import type { RecordedBallot } from "./ballot.js";

export type NoirReadClient = Pick<PublicClient, "readContract">;
export type NoirLogClient = Pick<PublicClient, "getContractEvents">;

export interface NoirPollKey {
  scheme: Address;
  governor: Address;
  token: Address;
  scope: bigint;
}

/** `tallyCursor(governor, token, scope)`. */
export interface NoirTallyCursor {
  /** Key id the poll pinned at `open` (0: the poll is not open yet). */
  keyId: number;
  ballots: number;
  processed: number;
  chainIn: bigint;
  stateIn: bigint;
  chainHead: bigint;
}

export interface NoirPollInfo extends NoirTallyCursor {
  pollId: bigint;
  /** The key ballots must be encrypted to (`keys(keyId)`). */
  pk: GrumpkinPoint;
  optionCount: number;
  isOpen: boolean;
  isClosed: boolean;
}

export async function readTallyCursor(client: NoirReadClient, p: NoirPollKey): Promise<NoirTallyCursor> {
  const [keyId, ballots, processed, chainIn, stateIn, chainHead] = await client.readContract({
    address: p.scheme,
    abi: noirVotingSchemeAbi,
    functionName: "tallyCursor",
    args: [p.governor, p.token, p.scope],
  });
  return { keyId: Number(keyId), ballots: Number(ballots), processed: Number(processed), chainIn, stateIn, chainHead };
}

/** A registered decryptor key (`keys(keyId)`); throws when the id is unknown. */
export async function readNoirKey(client: NoirReadClient, scheme: Address, keyId: number): Promise<GrumpkinPoint> {
  const [x, y] = await client.readContract({ address: scheme, abi: noirVotingSchemeAbi, functionName: "keys", args: [keyId] });
  const pk = { x, y };
  if (!isOnCurve(pk)) throw new Error(`NoirVotingScheme ${scheme} has no key ${keyId}`);
  return pk;
}

/** Registered decryptor keys a client trusts, by key id (`VaradaDeployment.noir.keys`). */
export type NoirPinnedKeys = Readonly<Record<number, GrumpkinPoint>>;

/**
 * The poll's pinned key id has no pinned point in this build: the scheme registered a key after the
 * build was made. Building the ballot anyway would trust the RPC for the key.
 */
export class NoirKeyNotPinned extends Error {
  constructor(readonly keyId: number) {
    super(`This poll uses voting key ${keyId}, which this version of the site does not know yet. Reload or update the site to vote.`);
    this.name = "NoirKeyNotPinned";
  }
}

/** The key read for the poll is not the point pinned for its key id (a misbehaving RPC or scheme). */
export class NoirKeyMismatch extends Error {
  constructor(readonly keyId: number) {
    super(`The voting key read for this poll (key ${keyId}) is not the one this site trusts; not voting. Try another RPC connection.`);
    this.name = "NoirKeyMismatch";
  }
}

/**
 * Checks a poll's key against the pinned keys: `keyId` must be pinned and `pk` must equal its
 * point. Throws {@link NoirKeyNotPinned} or {@link NoirKeyMismatch}; returns the pinned point.
 */
export function checkPinnedNoirKey(pins: NoirPinnedKeys, keyId: number, pk: GrumpkinPoint): GrumpkinPoint {
  const pinned = Object.prototype.hasOwnProperty.call(pins, keyId) ? pins[keyId] : undefined;
  if (!pinned) throw new NoirKeyNotPinned(keyId);
  if (pinned.x !== pk.x || pinned.y !== pk.y) throw new NoirKeyMismatch(keyId);
  return pinned;
}

/**
 * Key id a governor's next poll will pin: `keyIdOf(governor)`, or `defaultKeyId` when that is 0.
 * For an open poll prefer `readNoirPoll`, which reads the pinned id.
 */
export async function readGovernorKeyId(client: NoirReadClient, scheme: Address, governor: Address): Promise<number> {
  const own = await client.readContract({ address: scheme, abi: noirVotingSchemeAbi, functionName: "keyIdOf", args: [governor] });
  if (own !== 0) return Number(own);
  return Number(await client.readContract({ address: scheme, abi: noirVotingSchemeAbi, functionName: "defaultKeyId" }));
}

/**
 * Everything a voter needs to build a ballot, and a keeper to start a tally: the poll id, its
 * pinned key and the cursor. Throws when the poll has not been opened (no pinned key yet).
 */
export async function readNoirPoll(client: NoirReadClient, p: NoirPollKey): Promise<NoirPollInfo> {
  const base = { address: p.scheme, abi: noirVotingSchemeAbi } as const;
  const args = [p.governor, p.token, p.scope] as const;
  const [cursor, pollId, optionCount, isOpen, isClosed] = await Promise.all([
    readTallyCursor(client, p),
    client.readContract({ ...base, functionName: "pollId", args }),
    client.readContract({ ...base, functionName: "optionCountOf", args }),
    client.readContract({ ...base, functionName: "isOpen", args }),
    client.readContract({ ...base, functionName: "isClosed", args }),
  ]);
  if (cursor.keyId === 0) throw new Error("poll is not open (no pinned key)");
  const pk = await readNoirKey(client, p.scheme, cursor.keyId);
  return { ...cursor, pollId, pk, optionCount: Number(optionCount), isOpen, isClosed };
}

/**
 * Rebuilds a poll's recorded ballots from `BallotCast` + `BallotCiphertext` logs (emitted together
 * by every `castBallot`), in index order. Throws when an index is missing or the two logs of a
 * transaction disagree. The caller should still check the chain head (`planNoirTally` does).
 */
export async function readNoirBallots(
  client: NoirLogClient,
  p: NoirPollKey & { fromBlock?: bigint; toBlock?: bigint },
): Promise<RecordedBallot[]> {
  const filter = {
    address: p.scheme,
    abi: noirVotingSchemeAbi,
    args: { governor: p.governor, token: p.token, scope: p.scope },
    fromBlock: p.fromBlock ?? 0n,
    toBlock: p.toBlock ?? ("latest" as const),
    strict: true,
  } as const;
  const [casts, ciphers] = await Promise.all([
    client.getContractEvents({ ...filter, eventName: "BallotCast" }),
    client.getContractEvents({ ...filter, eventName: "BallotCiphertext" }),
  ]);
  return joinNoirBallotLogs(
    casts.map((l) => ({ transactionHash: l.transactionHash, logIndex: l.logIndex, voter: l.args.voter, weight: l.args.weight })),
    ciphers.map((l) => ({ transactionHash: l.transactionHash, logIndex: l.logIndex, index: l.args.index, ex: l.args.ex, ey: l.args.ey, c: l.args.c })),
  );
}

export interface BallotCastLog {
  transactionHash: string | null;
  logIndex: number | null;
  voter: Address;
  weight: bigint;
}

export interface BallotCiphertextLog {
  transactionHash: string | null;
  logIndex: number | null;
  index: bigint;
  ex: bigint;
  ey: bigint;
  c: bigint;
}

/**
 * Joins the two logs of each ballot (for indexers that store them separately): a ciphertext log is
 * paired with the `BallotCast` log right before it in the same transaction.
 */
export function joinNoirBallotLogs(casts: readonly BallotCastLog[], ciphers: readonly BallotCiphertextLog[]): RecordedBallot[] {
  const key = (tx: string | null, i: number | null) => `${tx ?? ""}:${i ?? -1}`;
  const castAt = new Map(casts.map((c) => [key(c.transactionHash, c.logIndex), c]));
  const out: RecordedBallot[] = [];
  for (const ct of ciphers) {
    const cast = castAt.get(key(ct.transactionHash, (ct.logIndex ?? 0) - 1));
    if (!cast) throw new Error(`BallotCiphertext ${ct.index} has no BallotCast before it`);
    const i = Number(ct.index);
    if (out[i]) throw new Error(`duplicate ballot index ${i}`);
    out[i] = { voter: getAddress(cast.voter), weight: cast.weight, ex: ct.ex, ey: ct.ey, c: ct.c };
  }
  for (let i = 0; i < out.length; i++) if (!out[i]) throw new Error(`missing ballot index ${i}`);
  if (out.length !== ciphers.length) throw new Error("ballot indexes are not contiguous");
  return out;
}
