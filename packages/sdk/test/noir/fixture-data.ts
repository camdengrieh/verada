// Loader of contracts/noir/test/fixtures/noir-voting.json (built by circuits/voting/js/fixtures.mjs).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { decodeNoirBallot, noirPollId, type NoirTallyParams, type RecordedBallot } from "../../src/noir/index.js";

export interface FixtureBallot {
  voter: Address;
  weight: number;
  ballot: Hex;
}
export interface FixturePoll {
  scope: number;
  optionCount: number;
  ballots: FixtureBallot[];
  counts?: string[];
  winner?: number;
  chainOut?: Hex;
  publicInputs?: Hex[];
  proof?: Hex;
  batches?: { count: number; chainOut: Hex; stateOut?: Hex; publicInputs: Hex[] }[];
}
export interface Fixture {
  chainId: number;
  scheme: Address;
  governor: Address;
  token: Address;
  pk: { x: Hex; y: Hex };
  polls: FixturePoll[];
}

const path = fileURLToPath(new URL("../../../../contracts/noir/test/fixtures/noir-voting.json", import.meta.url));
export const fixture = JSON.parse(readFileSync(path, "utf8")) as Fixture;
/** The fixtures' fixed TEST decryptor key (circuits/voting/js/fixtures.mjs); never a real key. */
export const FIXTURE_SK = 0x0badc0ffee0ddf00d5eed5eed5eed5eed5eed5eed5eed5eed5eed5eedn;
export const fixturePk = { x: BigInt(fixture.pk.x), y: BigInt(fixture.pk.y) };

export function recorded(p: FixturePoll): RecordedBallot[] {
  return p.ballots.map((b) => ({ voter: getAddress(b.voter), weight: BigInt(b.weight), ...decodeNoirBallot(b.ballot) }));
}

export function paramsOf(p: FixturePoll): NoirTallyParams {
  const pollId = noirPollId({ chainId: fixture.chainId, scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: p.scope });
  const outcome = p.scope === 2;
  return { pollId, pk: fixturePk, optionCount: p.optionCount, outcome, minCounted: outcome ? 5n : 0n, minWeight: 0n, minBallots: outcome ? 2 : 0 };
}

