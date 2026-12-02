// Cross-checks the TS port against the forge fixtures of contracts/noir/test/NoirVotingScheme.t.sol
// (built by circuits/voting/js/fixtures.mjs with the ballot program and native bb): poll ids,
// decryption, the chain, the batch layout and every public input the contract verifies.
import { describe, expect, it } from "vitest";
import {
  NOIR_NO_WINNER,
  decryptChoice,
  noirChainOf,
  planNoirTally,
  publicKeyOf,
} from "../../src/noir/index.js";
import type { Hex } from "viem";
import { FIXTURE_SK, fixture, fixturePk, paramsOf, recorded } from "./fixture-data.js";

const norm = (xs: readonly Hex[]) => xs.map((x) => x.toLowerCase());
const poll = (scope: number) => fixture.polls.find((p) => p.scope === scope)!;

describe("NoirVotingScheme fixtures", () => {
  it("uses the fixture key", () => {
    expect(publicKeyOf(FIXTURE_SK)).toEqual(fixturePk);
  });

  it("derives the contract's poll ids", () => {
    for (const p of fixture.polls) {
      const first = p.publicInputs ?? p.batches![0]!.publicInputs;
      expect(BigInt(first[0]!)).toBe(paramsOf(p).pollId);
    }
  });

  it("decrypts poll A: copied and out-of-range ballots count as nothing", () => {
    const p = poll(1);
    const { pollId } = paramsOf(p);
    expect(recorded(p).map((b) => decryptChoice(FIXTURE_SK, b, pollId, 4))).toEqual([2, 0, 2, 3, null, null]);
  });

  it("rebuilds the chain the contract checks", () => {
    const p = poll(1);
    expect(noirChainOf(paramsOf(p).pollId, recorded(p))).toBe(BigInt(p.chainOut!));
  });

  it("plans poll A (tally) with the exact public inputs of the fixture proof", () => {
    const p = poll(1);
    const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p), expect: { chainHead: BigInt(p.chainOut!) } });
    expect(plan.batches).toHaveLength(1);
    expect(norm(plan.batches[0]!.publicInputs)).toEqual(norm(p.publicInputs!));
    expect(plan.final).toEqual({ kind: "tally", counts: p.counts!.map(BigInt) });
    expect(plan.winner).toBe(NOIR_NO_WINNER);
  });

  it("plans poll B (outcome, quorum counting) and reveals only the winner", () => {
    const p = poll(2);
    const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p) });
    expect(norm(plan.batches[0]!.publicInputs)).toEqual(norm(p.publicInputs!));
    expect(plan.final).toEqual({ kind: "outcome", winner: p.winner });
    expect(plan.valid).toBe(2); // the weight-3 ballot is below minCounted = 5
  });

  it("plans poll C in two batches (32 + 8) with the intermediate state commitment", () => {
    const p = poll(3);
    const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p) });
    expect(plan.batches.map((b) => b.ballots.length)).toEqual([32, 8]);
    for (const [i, b] of plan.batches.entries()) expect(norm(b.publicInputs)).toEqual(norm(p.batches![i]!.publicInputs));
    expect(plan.batches[0]!.output.stateOut).toBe(BigInt(p.batches![0]!.stateOut!));
    expect(plan.counts).toEqual(p.counts!.map(BigInt));

    // Resuming after the first batch landed on chain: only the final batch is planned.
    const resumed = planNoirTally({
      params: paramsOf(p),
      sk: FIXTURE_SK,
      ballots: recorded(p),
      processed: 32,
      expect: { chainIn: BigInt(p.batches![0]!.chainOut), stateIn: BigInt(p.batches![0]!.stateOut!), ballots: 40 },
    });
    expect(resumed.batches).toHaveLength(1);
    expect(norm(resumed.batches[0]!.publicInputs)).toEqual(norm(p.batches![1]!.publicInputs));
  });

  it("refuses a wrong key, a wrong chain head and a non-boundary cursor", () => {
    const p = poll(1);
    const ballots = recorded(p);
    expect(() => planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK + 1n, ballots })).toThrow(/secret/);
    expect(() => planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots, expect: { chainHead: 1n } })).toThrow(/chain head/);
    expect(() => planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots, processed: 3 })).toThrow(/boundary/);
  });
});
