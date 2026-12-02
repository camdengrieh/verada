// The shipped circuits (circuits/*.json) through noir_js and bb.js / native bb: the ballot circuit
// accepts what the TS encryption builds (and proves), and the tally circuit returns what
// `planNoirTally` predicts. Native bb checks run when bb is installed (`$BB` or ~/.bb/bb).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NOIR_COMPILER_VERSION,
  NOIR_TALLY_VK_HASH,
  ballotCircuitInputs,
  encryptBallot,
  noirKeygen,
  planNoirTally,
  randomScalar,
  type NoirCompiledCircuit,
} from "../../src/noir/index.js";
import { buildBallotWithCircuit, createBbJsProver, executeCircuit, executeTallyCircuit, proveWithBbJs } from "../../src/noir/prover.js";
import { FIXTURE_SK, fixture, paramsOf, recorded } from "./fixture-data.js";

const read = (name: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../circuits/${name}.json`, import.meta.url)), "utf8")) as NoirCompiledCircuit;
const ballotCircuit = read("ballot");
const tallyCircuit = read("tally");
const BB = process.env.BB ?? `${process.env.HOME}/.bb/bb`;
const itNative = existsSync(BB) ? it : it.skip;

describe("shipped circuits", () => {
  it("were compiled with the pinned nargo", () => {
    expect(ballotCircuit.noir_version).toBe(NOIR_COMPILER_VERSION);
    expect(tallyCircuit.noir_version).toBe(NOIR_COMPILER_VERSION);
  });

  itNative("tally has the VK of the deployed TallyVerifier", async () => {
    const { vkHashNative } = await import("../../src/noir/native.js");
    expect(await vkHashNative(tallyCircuit)).toBe(NOIR_TALLY_VK_HASH);
  }, 120_000);
});

describe("ballot circuit", () => {
  const { pk } = noirKeygen();
  const voter = "0x0000000000000000000000000000000000007001" as const;

  it("executes to the same (ex, ey, c) as the TS encryption", async () => {
    for (const [optionCount, choice] of [[2, 0], [4, 3], [32, 31], [32, 17]] as const) {
      const e = randomScalar();
      const ts = encryptBallot({ pk, pollId: 99n, voter, optionCount, choice, e });
      const circuit = await buildBallotWithCircuit(ballotCircuit, { pk, pollId: 99n, voter, optionCount, choice, e });
      expect(circuit.bytes).toBe(ts.bytes);
    }
  }, 60_000);

  it("rejects an out-of-range choice", async () => {
    const inputs = { ...ballotCircuitInputs({ pk, pollId: 1n, voter, optionCount: 4, choice: 3, e: 5n }), choice: 4 };
    await expect(executeCircuit(ballotCircuit, inputs)).rejects.toThrow();
  });

  it("proves one ballot with bb.js (UltraHonk, EVM target) and the proof verifies", async () => {
    const b = await buildBallotWithCircuit(ballotCircuit, { pk, pollId: 7n, voter, optionCount: 8, choice: 5 });
    const prover = await createBbJsProver(ballotCircuit);
    try {
      const proof = await prover.prove(b.witness);
      // Public inputs: poll_id, voter, pk_x, pk_y, option_count, then the returned (ex, ey, c).
      expect(proof.publicInputs.slice(-3).map(BigInt)).toEqual([b.ex, b.ey, b.c]);
      expect(BigInt(proof.publicInputs[0]!)).toBe(7n);
      expect(await prover.verify(proof)).toBe(true);
      const tampered = { ...proof, publicInputs: [...proof.publicInputs.slice(0, -1), `0x${(b.c + 1n).toString(16).padStart(64, "0")}` as const] };
      expect(await prover.verify(tampered)).toBe(false);
    } finally {
      await prover.destroy();
    }
  }, 300_000);
});

describe("tally circuit", () => {
  it("returns what planNoirTally predicts for every fixture batch", async () => {
    for (const p of fixture.polls) {
      const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p) });
      for (const b of plan.batches) {
        const { output } = await executeTallyCircuit(tallyCircuit, b.inputs);
        expect(output).toEqual(b.output);
      }
    }
  }, 300_000);

  itNative("proves a batch natively with the planned public inputs", async () => {
    const { proveNative } = await import("../../src/noir/native.js");
    const p = fixture.polls.find((x) => x.scope === 1)!;
    const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p) });
    const { witness } = await executeTallyCircuit(tallyCircuit, plan.batches[0]!.inputs);
    const proof = await proveNative(tallyCircuit, witness);
    expect(proof.publicInputs).toEqual(plan.batches[0]!.publicInputs);
    expect((proof.proof.length - 2) / 2).toBeGreaterThan(1000);
  }, 300_000);

  it("proves a tally batch with bb.js (WASM) with the planned public inputs", async () => {
    const p = fixture.polls.find((x) => x.scope === 2)!;
    const plan = planNoirTally({ params: paramsOf(p), sk: FIXTURE_SK, ballots: recorded(p) });
    const { witness } = await executeTallyCircuit(tallyCircuit, plan.batches[0]!.inputs);
    const proof = await proveWithBbJs(tallyCircuit, witness);
    expect(proof.publicInputs).toEqual(plan.batches[0]!.publicInputs);
  }, 900_000);
});
