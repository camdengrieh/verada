/**
 * Image smoke test of the Noir tally prover: the pinned native bb and the shipped tally circuit
 * (VK hash equal to the deployed verifier's), noir_js loading from the publisher's own
 * dependencies, and one real proof of a two-ballot poll under a throwaway TEST key. No network.
 *   docker run --rm --entrypoint node_modules/.bin/tsx <image> scripts/noir-smoke.ts
 */
import { encryptBallot, noirChainOf, noirKeygen, noirPollId, type RecordedBallot } from "@varada/sdk/noir";
import { getAddress } from "viem";
import { createNativeBackend, createNoirTallyProver, type NoirPollState } from "../src/keeper/noir.js";

const key = noirKeygen();
const ref = {
  scheme: getAddress("0x3371fD6226D48FdD7DC7fa51849386e9933861fF"),
  governor: getAddress("0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6"),
  token: getAddress("0x00000000000000000000000000000000000000b1"),
  scope: 1n,
};
const pollId = noirPollId({ chainId: 8453, ...ref });
const ballots: RecordedBallot[] = [0, 1].map((i) => {
  const voter = getAddress(`0x${(0xa1 + i).toString(16).padStart(40, "0")}`);
  const b = encryptBallot({ pk: key.pk, pollId, voter, optionCount: 3, choice: i + 1 });
  return { voter, weight: BigInt(10 + i), ex: b.ex, ey: b.ey, c: b.c };
});
const st: NoirPollState = {
  pollId, pk: key.pk, optionCount: 3, outcome: false, minCounted: 0n, minWeight: 0n, minBallots: 0,
  keyId: 1, opened: true, isClosed: true, isFinal: false, ballots: 2, processed: 0, chainIn: pollId, stateIn: 0n, chainHead: noirChainOf(pollId, ballots),
};
const backend = createNativeBackend();
const t0 = Date.now();
const tool = await backend.init!();
const prover = createNoirTallyProver({ reader: { poll: async () => st }, ballots: { ballots: async () => ballots }, keys: [key], backend });
const r = await prover.next({ ...ref, outcome: false });
console.log(JSON.stringify({ ok: true, ...tool, tx: r.action.kind, executeMs: r.executeMs, proveMs: r.proveMs, totalMs: Date.now() - t0 }));
