// Builds the forge fixtures of contracts/noir/test/NoirVotingScheme.t.sol: ballots made with the
// ballot program (as the browser would), tally proofs made with native bb (as the keeper would),
// plus timings. Run after `nargo compile --workspace` in circuits/voting:
//   node circuits/voting/js/fixtures.mjs
// The decryptor key here is a fixed TEST key; never reuse it.
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BATCH, buildBallot, executeTally, mul, pollId, proveNative, tallyInputs } from "./voting.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "..", "..", "..", "contracts", "noir", "test", "fixtures", "noir-voting.json");

// Fixed addresses the forge test deploys to (deployCodeTo), chain id 31337.
const ctx = {
  chainId: 31337,
  scheme: "0x5c4e3e0000000000000000000000000000000001",
  governor: "0x5c4e3e00000000000000000000000000000000a1",
  token: "0x5c4e3e00000000000000000000000000000000b1",
};
const SK = 0x0badc0ffee0ddf00d5eed5eed5eed5eed5eed5eed5eed5eed5eed5eedn; // TEST ONLY
const PK = mul(SK);
const voter = (i) => "0x" + (0x7000n + BigInt(i)).toString(16).padStart(40, "0");
const hex = (v) => "0x" + BigInt(v).toString(16);
const timings = [];

async function ballotsFor(poll, optionCount, specs) {
  const out = [];
  for (const s of specs) {
    if (s.copyOf !== undefined) {
      const src = out[s.copyOf];
      out.push({ voter: voter(s.v), weight: s.w, ex: src.ex, ey: src.ey, c: src.c, bytes: src.bytes });
      continue;
    }
    const t0 = performance.now();
    // An out-of-range choice is built as if the poll had 32 options (the browser never does this).
    const b = await buildBallot({ pk: PK, poll, voter: voter(s.v), optionCount: s.choice < optionCount ? optionCount : 32, choice: s.choice });
    timings.push({ step: "buildBallot (noir_js execute)", ms: performance.now() - t0 });
    out.push({ voter: voter(s.v), weight: s.w, ...b });
  }
  return out;
}

async function prove(label, inputs) {
  const ex = await executeTally(inputs);
  const pr = proveNative("tally", ex.witness);
  timings.push({ step: `tally execute (${label})`, ms: ex.ms }, { step: `tally prove native bb (${label})`, ms: pr.ms });
  return { ...ex, ...pr };
}

const enc = (b) => ({ voter: b.voter, weight: b.weight, ballot: b.bytes });

async function main() {
  const polls = [];

  // Poll A, scope 1: tally poll, 4 options. Voter 5 copies voter 1's ciphertext, voter 6 sends an
  // out-of-range option: both are recorded and counted as nothing.
  {
    const poll = pollId({ ...ctx, scope: 1 });
    const bs = await ballotsFor(poll, 4, [
      { v: 1, w: 100, choice: 2 },
      { v: 2, w: 50, choice: 0 },
      { v: 3, w: 7, choice: 2 },
      { v: 4, w: 9, choice: 3 },
      { v: 5, w: 1000, copyOf: 0 },
      { v: 6, w: 11, choice: 7 },
    ]);
    const r = await prove("A: 6 ballots", tallyInputs({ poll, pk: PK, sk: SK, optionCount: 4, chainIn: poll, finalize: true, ballots: bs }));
    polls.push({ scope: 1, optionCount: 4, voters: bs.map((b) => b.voter), ballots: bs.map(enc), counts: r.counts.slice(0, 4).map(String), chainOut: hex(r.chainOut), proof: r.proof, publicInputs: r.publicInputs });
  }

  // Poll B, scope 2: outcome poll, 3 options, counted weight 5, minBallots 2. The weight-3 ballot
  // adds weight but does not count toward minBallots. Counts [0, 10, 13] stay private; winner 2.
  {
    const poll = pollId({ ...ctx, scope: 2 });
    const bs = await ballotsFor(poll, 3, [
      { v: 1, w: 10, choice: 1 },
      { v: 2, w: 10, choice: 2 },
      { v: 3, w: 3, choice: 2 },
    ]);
    const r = await prove("B: outcome", tallyInputs({ poll, pk: PK, sk: SK, optionCount: 3, outcome: true, minCounted: 5n, minWeight: 0n, minBallots: 2, chainIn: poll, finalize: true, ballots: bs }));
    if (r.winner !== 2) throw new Error(`unexpected winner ${r.winner}`);
    polls.push({ scope: 2, optionCount: 3, voters: bs.map((b) => b.voter), ballots: bs.map(enc), winner: r.winner, chainOut: hex(r.chainOut), proof: r.proof, publicInputs: r.publicInputs });
  }

  // Poll C, scope 3: 40 ballots, two batches (32 + 8). Voter i picks option i % 5, weight i + 1.
  {
    const poll = pollId({ ...ctx, scope: 3 });
    const specs = Array.from({ length: 40 }, (_, i) => ({ v: 100 + i, w: i + 1, choice: i % 5 }));
    const bs = await ballotsFor(poll, 5, specs);
    const first = await prove("C: batch 1 of 32", tallyInputs({ poll, pk: PK, sk: SK, optionCount: 5, chainIn: poll, finalize: false, ballots: bs.slice(0, BATCH) }));
    // The keeper's own running counts (it decrypted the batch); the circuit re-checks them.
    const running = Array(32).fill(0n);
    let valid = 0;
    specs.slice(0, BATCH).forEach((s) => { running[s.choice] += BigInt(s.w); valid += 1; });
    const second = await prove("C: final batch of 8", tallyInputs({ poll, pk: PK, sk: SK, optionCount: 5, chainIn: first.chainOut, stateIn: first.stateOut, finalize: true, ballots: bs.slice(BATCH), prev: { counts: running, valid } }));
    polls.push({
      scope: 3,
      optionCount: 5,
      voters: bs.map((b) => b.voter), ballots: bs.map(enc),
      counts: second.counts.slice(0, 5).map(String),
      batches: [
        { count: BATCH, chainOut: hex(first.chainOut), stateOut: hex(first.stateOut), proof: first.proof, publicInputs: first.publicInputs },
        { count: 40 - BATCH, chainOut: hex(second.chainOut), proof: second.proof, publicInputs: second.publicInputs },
      ],
    });
  }

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ note: "TEST decryptor key; generated by circuits/voting/js/fixtures.mjs", ...ctx, pk: { x: hex(PK.x), y: hex(PK.y) }, polls }, null, 1));
  const agg = {};
  for (const t of timings) (agg[t.step] ??= []).push(t.ms);
  for (const [k, v] of Object.entries(agg)) console.log(`${k}: n=${v.length} median ${v.sort((a, b) => a - b)[v.length >> 1].toFixed(1)} ms`);
  console.log(`wrote ${OUT}`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
