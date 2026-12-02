import { encodePlainBallot, assertOption, type VaradaDeployment, type VotingSchemeKind } from "@varada/sdk";
import { noirVotingSchemeAbi, zamaVotingSchemeAbi } from "@varada/sdk/abis";
import { checkPinnedNoirKey, decodeNoirBallot, noirPollId, type GrumpkinPoint, type NoirPinnedKeys, type NoirPollKey } from "@varada/sdk/noir";
import { isHex, keccak256, toHex, type Address, type Hex } from "viem";
import { buildFheBallot, type Encryptor } from "./ballot";
import type { NoirBallotJob, NoirBallotResult } from "./noir/ballot-builder";

/** One ballot: an option index for a governor's poll (`scope` is the epoch or the proposal id). */
export interface BallotRequest {
  /** Voting scheme the ballot is sent to (and the encrypted input is bound to). */
  scheme: Address;
  governor: Address;
  token: Address;
  scope: bigint;
  choice: number;
  /** The voter. Encrypted inputs are bound to them, so they must send the transaction themselves. */
  voter: Address;
}

/** `IVotingScheme.castBallot(governor, token, scope, ballot)`, sent by the voter to the scheme. */
export interface CastBallotCall {
  functionName: "castBallot";
  args: readonly [Address, Address, bigint, Hex];
}

/**
 * Seam between the UI and the voting scheme. An adapter turns a choice into ballot bytes; the UI
 * always sends the same `castBallot` call to the scheme.
 */
export interface VoteAdapter {
  id: string;
  label: string;
  /** True when the choice is hidden on-chain. */
  private: boolean;
  /** True while the adapter is a stand-in that provides no vote privacy. */
  placeholder: boolean;
  buildCall(request: BallotRequest): Promise<CastBallotCall>;
}

function call(r: BallotRequest, ballot: Hex): CastBallotCall {
  return { functionName: "castBallot", args: [r.governor, r.token, r.scope, ballot] };
}

/** Zama FHE ballots: the option index is encrypted for `(scheme, voter)` before it leaves the browser. */
export function zamaVoteAdapter(getEncryptor: () => Promise<Encryptor>): VoteAdapter {
  return {
    id: "zama-fhe",
    label: "Encrypted ballot (Zama FHE)",
    private: true,
    placeholder: false,
    async buildCall(r) {
      assertOption(r.choice);
      const ballot = await buildFheBallot(await getEncryptor(), {
        contractAddress: r.scheme,
        userAddress: r.voter,
        choice: r.choice,
      });
      return call(r, ballot);
    },
  };
}

/** What the Noir adapter reads about a poll before building a ballot (`readNoirPoll` of the SDK). */
export interface NoirPollView {
  pollId: bigint;
  /** Id of the key the poll pinned at `open` (`tallyCursor().keyId`). */
  keyId: number;
  /** That key as the RPC returned it (`keys(keyId)`); only used when it equals the build's pin. */
  pk: GrumpkinPoint;
  optionCount: number;
  isOpen: boolean;
}

/**
 * What this site build trusts for Noir ballots, from the SDK's bundled deployment record and never
 * from an RPC: the scheme ballots may be sent to, and the registered decryptor keys by id.
 */
export interface NoirTrust {
  scheme: Address;
  keys: NoirPinnedKeys;
}

/** The build's {@link NoirTrust} for a deployment; throws when the record has no Noir scheme. */
export function noirTrustOf(deployment: Pick<VaradaDeployment, "votingScheme" | "noir">): NoirTrust {
  if (!deployment.noir) throw new Error("This site build has no Noir voting scheme for this chain; not voting");
  return { scheme: deployment.votingScheme, keys: deployment.noir.keys };
}

export interface NoirVoteAdapterOptions {
  /** The app chain id: the poll id binds it, and the adapter checks the chain's answer against it. */
  chainId: number;
  /**
   * The scheme and keys this build trusts (read when a ballot is built, so a build without them
   * only fails at voting time). The poll's scheme must be this scheme and its pinned key one of
   * these keys, or no ballot is built: the RPC is trusted for neither.
   */
  trust(): NoirTrust;
  /** Reads the poll id and pinned key through the private RPC (the voter's isolation key). */
  readPoll(key: NoirPollKey): Promise<NoirPollView>;
  /** Builds the ballot (the Web Worker in the browser). */
  build(job: NoirBallotJob): Promise<NoirBallotResult>;
  /** Also prove the ballot circuit locally (a self-check; the proof is never sent). */
  prove: boolean;
  /** Told about each built ballot (timings, proof check); never the choice or `e`. */
  onBuilt?(result: Pick<NoirBallotResult, "timings" | "proof">): void;
}

/**
 * NoirVotingScheme ballots (Base): the choice is encrypted in the browser to the poll's pinned
 * decryptor key, bound to the poll and to the voter, by executing the ballot circuit in a Web
 * Worker. No relayer: the only network access is the two reads of the poll (pollId and the pinned
 * key), through the private RPC. Neither read is trusted on its own: the scheme must be the build's
 * and the key the one the build pins for the poll's key id.
 */
export function noirVoteAdapter(opts: NoirVoteAdapterOptions): VoteAdapter {
  return {
    id: "noir",
    label: "Encrypted ballot (Noir)",
    private: true,
    placeholder: false,
    async buildCall(r) {
      assertOption(r.choice);
      const trust = opts.trust();
      // The scheme comes from indexer or chain reads; ballots only go to the one this build names.
      if (typeof r.scheme !== "string" || r.scheme.toLowerCase() !== trust.scheme.toLowerCase()) throw new Error("This poll's voting scheme is not the one this site trusts; not voting");
      const key: NoirPollKey = { scheme: trust.scheme, governor: r.governor, token: r.token, scope: r.scope };
      const poll = await opts.readPoll(key);
      if (!poll.isOpen) throw new Error("This poll is not taking ballots right now");
      if (r.choice >= poll.optionCount) throw new Error(`Option must be between 0 and ${poll.optionCount - 1}`);
      // The poll id is derived from public values: a different answer means the RPC or the scheme is not the one configured.
      const expected = noirPollId({ chainId: opts.chainId, ...key });
      if (poll.pollId !== expected) throw new Error("The voting scheme returned an unexpected poll id; not voting");
      // Encrypt to the build's pinned point, never to what the RPC returned (they must be equal).
      const pk = checkPinnedNoirKey(trust.keys, poll.keyId, poll.pk);
      const built = await opts.build({ pk, pollId: poll.pollId, voter: r.voter, optionCount: poll.optionCount, choice: r.choice, prove: opts.prove });
      // Same checks as castBallot: 96 bytes, a curve point and a field element.
      decodeNoirBallot(built.bytes);
      opts.onBuilt?.({ timings: built.timings, proof: built.proof });
      return call(r, built.bytes);
    },
  };
}

/** DEVELOPMENT ONLY: plaintext ballots (`abi.encode(uint8)`) for the mock scheme. No privacy. */
export const plainVoteAdapter: VoteAdapter = {
  id: "dev-plain",
  label: "Plaintext ballot (development mock scheme, NOT private)",
  private: false,
  placeholder: true,
  async buildCall(r) {
    return call(r, encodePlainBallot(r.choice));
  },
};

/**
 * The adapter for this build: plaintext only when `devPlainBallots` was set at build time; else the
 * chain's scheme from config (Zama on Ethereum, Noir on Base). The Noir adapter is built lazily, so a
 * Zama build never constructs it.
 */
export function selectVoteAdapter(
  cfg: { devPlainBallots: boolean; votingScheme?: VotingSchemeKind },
  getEncryptor: () => Promise<Encryptor>,
  noir?: () => VoteAdapter,
): VoteAdapter {
  if (cfg.devPlainBallots) return plainVoteAdapter;
  if (cfg.votingScheme === "noir") {
    if (!noir) throw new Error("Noir ballots are not available in this build");
    return noir();
  }
  return zamaVoteAdapter(getEncryptor);
}

export const schemeContract = { abi: zamaVotingSchemeAbi } as const;

/** The scheme ABI the ballot is sent with (`castBallot` is `IVotingScheme`'s on both). */
export function schemeContractFor(kind: VotingSchemeKind | undefined) {
  return kind === "noir" ? ({ abi: noirVotingSchemeAbi } as const) : schemeContract;
}

/** A cause id is either a bytes32 hex string or a plain org identifier hashed with keccak256. */
export function toCauseId(input: string): Hex | null {
  const value = input.trim();
  if (value === "") return null;
  if (isHex(value) && value.length === 66) return value;
  return keccak256(toHex(value));
}

/** Parses a user-typed option index (0-based). */
export function parseChoice(input: string, optionCount: number): number | string {
  const n = Number(input);
  if (input.trim() === "" || !Number.isInteger(n)) return "Choose an option";
  if (n < 0 || n >= optionCount) return `Option must be between 0 and ${optionCount - 1}`;
  return n;
}
