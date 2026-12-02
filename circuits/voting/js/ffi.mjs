// forge `vm.ffi` bridge for the mainnet-fork end-to-end test (contracts/noir/test/NoirLiveE2EFork.t.sol).
// Prints one 0x-hex ABI blob on stdout and nothing else.
//   node ffi.mjs ballot <abi: (uint256 pkx, uint256 pky, uint256 pollId, address voter, uint8 optionCount, uint8 choice)>
//     -> the 96-byte ballot (what the browser would build)
//   node ffi.mjs tally <abi: TallyRequest>
//     -> abi.encode(bytes proof, uint256 chainOut, uint256 stateOut, uint64[] counts, uint8 winner)
//        (what the keeper would prove; native bb, `-t evm`)
// Needs `nargo compile --workspace` in circuits/voting first.
import { decodeAbiParameters, encodeAbiParameters } from "viem";
import { buildBallot, executeTally, proveNative, tallyInputs } from "./voting.mjs";

const TALLY_REQUEST = [
  {
    type: "tuple",
    components: [
      { name: "poll", type: "uint256" },
      { name: "pkx", type: "uint256" },
      { name: "pky", type: "uint256" },
      { name: "sk", type: "uint256" },
      { name: "optionCount", type: "uint8" },
      { name: "outcome", type: "bool" },
      { name: "minCounted", type: "uint64" },
      { name: "minWeight", type: "uint64" },
      { name: "minBallots", type: "uint32" },
      { name: "chainIn", type: "uint256" },
      { name: "stateIn", type: "uint256" },
      { name: "finalize", type: "bool" },
      {
        name: "ballots",
        type: "tuple[]",
        components: [
          { name: "voter", type: "address" },
          { name: "weight", type: "uint64" },
          { name: "ex", type: "uint256" },
          { name: "ey", type: "uint256" },
          { name: "c", type: "uint256" },
        ],
      },
      { name: "prevCounts", type: "uint64[]" },
      { name: "prevValid", type: "uint32" },
    ],
  },
];

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "ballot") {
    const [pkx, pky, poll, voter, optionCount, choice] = decodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint8" }, { type: "uint8" }],
      arg,
    );
    const b = await buildBallot({ pk: { x: pkx, y: pky }, poll, voter, optionCount, choice });
    process.stdout.write(b.bytes);
    return;
  }
  if (cmd === "tally") {
    const [q] = decodeAbiParameters(TALLY_REQUEST, arg);
    const inputs = tallyInputs({
      poll: q.poll,
      pk: { x: q.pkx, y: q.pky },
      sk: q.sk,
      optionCount: q.optionCount,
      outcome: q.outcome,
      minCounted: q.minCounted,
      minWeight: q.minWeight,
      minBallots: q.minBallots,
      chainIn: q.chainIn,
      stateIn: q.stateIn,
      finalize: q.finalize,
      ballots: q.ballots,
      prev: q.prevCounts.length ? { counts: [...q.prevCounts, ...Array(32 - q.prevCounts.length).fill(0n)], valid: q.prevValid } : undefined,
    });
    const r = await executeTally(inputs);
    const p = proveNative("tally", r.witness);
    process.stdout.write(
      encodeAbiParameters(
        [{ type: "bytes" }, { type: "uint256" }, { type: "uint256" }, { type: "uint64[]" }, { type: "uint8" }],
        [p.proof, r.chainOut, r.stateOut, r.counts, r.winner],
      ),
    );
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

main().then(() => process.exit(0), (e) => { process.stderr.write(String(e?.stack ?? e)); process.exit(1); });
