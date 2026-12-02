// Proving-time and verifier-gas benchmarks behind docs/design/noir-voting-scheme.md.
//   node circuits/voting/js/bench-bbjs.mjs [circuit ...]     (default: ballot ballot_elgamal tally)
// For each circuit (compiled into circuits/voting/target): witness generation with noir_js, native
// bb proving (`-t evm`), bb.js (WASM) proving with 1 and 8 threads, and a gas fixture
// (contracts/noir/test/fixtures/gas/<name>.json) plus its Solidity verifier
// (contracts/noir/src/<Name>Verifier.sol) for NoirVerifierGas.t.sol. A circuit name with a suffix
// (tally_b128) reads target/<name>.json, so a resized copy of a circuit can be benchmarked too.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { G, mul, randomScalar, buildBallot, tallyInputs, pollId, loadCircuit, proveNative, TARGET } from "./voting.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = join(here, "..", "..", "..", "contracts");
const BB = process.env.BB ?? `${process.env.HOME}/.bb/bb`;
const hex = (v) => "0x" + BigInt(v).toString(16);
const lo = (s) => s & ((1n << 128n) - 1n);
const hi = (s) => s >> 128n;
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

async function inputsFor(name) {
  const sk = randomScalar();
  const pk = mul(sk);
  const poll = pollId({ chainId: 1, scheme: "0x0000000000000000000000000000000000000001", governor: "0x0000000000000000000000000000000000000002", token: "0x0000000000000000000000000000000000000003", scope: 1 });
  if (name === "ballot") {
    const e = randomScalar();
    return { poll_id: hex(poll), voter: "0x7001", pk_x: hex(pk.x), pk_y: hex(pk.y), option_count: 32, e_lo: hex(lo(e)), e_hi: hex(hi(e)), choice: 17 };
  }
  if (name === "ballot_elgamal") {
    const keys = Array.from({ length: 32 }, () => mul(randomScalar())).map((p) => ({ x: hex(p.x), y: hex(p.y) }));
    const r = randomScalar();
    return { poll_id: hex(poll), voter: "0x7001", weight: "123456789", option_count: 32, keys, r_lo: hex(lo(r)), r_hi: hex(hi(r)), choice: 17 };
  }
  if (name.startsWith("tally")) {
    const circuit = loadCircuit(name);
    const batch = circuit.abi.parameters.find((p) => p.name === "ballots").type.length;
    const n = Number(process.env.TALLY_BALLOTS ?? batch);
    const ballots = [];
    for (let i = 0; i < n; i++) {
      const voter = "0x" + (0x9000 + i).toString(16);
      const b = await buildBallot({ pk, poll, voter, optionCount: 32, choice: i % 32 });
      ballots.push({ voter, weight: 1000 + i, ex: b.ex, ey: b.ey, c: b.c });
    }
    const inputs = tallyInputs({ poll, pk, sk, optionCount: 32, chainIn: poll, finalize: true, ballots: [] });
    // Pad/size to the circuit's batch.
    const pad = { voter: "0x0", weight: "0", ex: hex(G.x), ey: hex(G.y), c: "0x0" };
    inputs.ballots = ballots.map((b) => ({ voter: b.voter, weight: String(b.weight), ex: hex(b.ex), ey: hex(b.ey), c: hex(b.c) }));
    while (inputs.ballots.length < batch) inputs.ballots.push(pad);
    inputs.count = n;
    return inputs;
  }
  throw new Error(`no inputs for ${name}`);
}

const contractName = (name) => name.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("") + "Verifier";

async function bench(name) {
  const circuit = loadCircuit(name);
  const inputs = await inputsFor(name);
  const noir = new Noir(circuit);
  const execMs = [];
  let witness;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    ({ witness } = await noir.execute(inputs));
    execMs.push(performance.now() - t0);
  }
  const gates = JSON.parse(execFileSync(BB, ["gates", "-b", join(TARGET, `${name}.json`)], { stdio: ["ignore", "pipe", "ignore"] }).toString()).functions[0].circuit_size;

  const native = [];
  let nat;
  for (let i = 0; i < 3; i++) {
    nat = proveNative(name, witness);
    native.push(nat.ms);
  }

  const wasm = {};
  for (const threads of [1, 8]) {
    const api = await Barretenberg.new({ threads });
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    const times = [];
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now();
      const p = await backend.generateProof(witness, { verifierTarget: "evm" });
      times.push(performance.now() - t0);
      if (i === 1 && !(await backend.verifyProof(p, { verifierTarget: "evm" }))) throw new Error("bb.js proof did not verify");
    }
    await api.destroy();
    wasm[threads] = times;
  }

  // Gas fixture + verifier.
  const gasDir = join(CONTRACTS, "noir", "test", "fixtures", "gas");
  mkdirSync(gasDir, { recursive: true });
  writeFileSync(join(gasDir, `${name}.json`), JSON.stringify({ proof: nat.proof, publicInputs: nat.publicInputs }));
  const sol = join(nat.dir, "Verifier.sol");
  execFileSync(BB, ["write_solidity_verifier", "-k", join(nat.dir, "vk"), "-o", sol, "-t", "evm"], { stdio: "ignore" });
  const cn = contractName(name);
  writeFileSync(join(CONTRACTS, "noir", "src", `${cn}.sol`), readFileSync(sol, "utf8").replace(/^contract HonkVerifier is/m, `contract ${cn} is`));

  const r = {
    circuit: name,
    gates,
    publicInputs: nat.publicInputs.length,
    proofBytes: (nat.proof.length - 2) / 2,
    executeMs: +median(execMs).toFixed(1),
    nativeProveMs: +median(native).toFixed(0),
    bbjs1ThreadMs: wasm[1].map((t) => +t.toFixed(0)),
    bbjs8ThreadsMs: wasm[8].map((t) => +t.toFixed(0)),
  };
  console.log(JSON.stringify(r));
  return r;
}

/**
 * Reference only: the same circuit proven without ZK and checked by bb's `--optimized` verifier.
 * NOT usable for the scheme (the tally witness holds the decryptor key and every choice).
 */
async function benchNoZk(name) {
  const circuit = loadCircuit(name);
  const { witness } = await new Noir(circuit).execute(await inputsFor(name));
  const dir = proveNative(name, witness).dir;
  writeFileSync(join(dir, "w.gz"), witness);
  execFileSync(BB, ["prove", "-b", join(TARGET, `${name}.json`), "-w", join(dir, "w.gz"), "-o", join(dir, "nozk"), "-t", "evm-no-zk", "--write_vk"], { stdio: "ignore" });
  const proof = readFileSync(join(dir, "nozk", "proof"));
  const pi = readFileSync(join(dir, "nozk", "public_inputs"));
  const publicInputs = [];
  for (let i = 0; i < pi.length; i += 32) publicInputs.push("0x" + pi.subarray(i, i + 32).toString("hex"));
  writeFileSync(join(CONTRACTS, "noir", "test", "fixtures", "gas", `${name}_nozk.json`), JSON.stringify({ proof: "0x" + proof.toString("hex"), publicInputs }));
  const sol = join(dir, "NoZk.sol");
  execFileSync(BB, ["write_solidity_verifier", "-k", join(dir, "nozk", "vk"), "-o", sol, "-t", "evm-no-zk", "--optimized"], { stdio: "ignore" });
  const cn = contractName(name).replace(/Verifier$/, "NoZkOptVerifier");
  writeFileSync(join(CONTRACTS, "noir", "src", `${cn}.sol`), readFileSync(sol, "utf8").replace(/^contract HonkVerifier is/m, `contract ${cn} is`));
  console.log(JSON.stringify({ circuit: name, variant: "evm-no-zk --optimized", proofBytes: proof.length }));
}

const args = process.argv.slice(2);
const noZk = args.includes("--no-zk");
const names = args.filter((a) => !a.startsWith("--"));
for (const n of names.length ? names : ["ballot", "ballot_elgamal", "tally"]) await (noZk ? benchNoZk(n) : bench(n));
process.exit(0);
