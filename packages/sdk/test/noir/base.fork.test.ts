/**
 * End to end against the deployed NoirVotingScheme on a local anvil fork of Base, with a fresh
 * TEST decryptor key (never the real one): the SDK builds the ballots, rebuilds them from logs,
 * plans the batches, proves with native bb and the deployed TallyVerifier accepts. Also checks the
 * chain step against the deployed NoirBallotChain and the poll id against the scheme. Skipped
 * unless BASE_FORK_RPC_URL points at an anvil fork of Base (it impersonates the owner):
 *   anvil --fork-url https://mainnet.base.org --port 28545 &
 *   BASE_FORK_RPC_URL=http://127.0.0.1:28545 pnpm --filter @varada/sdk exec vitest run test/noir/base.fork.test.ts
 */
import { existsSync } from "node:fs";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  getAddress,
  http,
  parseEther,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { base } from "viem/chains";
import { beforeAll, describe, expect, it } from "vitest";
import { noirBallotChainAbi } from "../../src/abis/NoirBallotChain.js";
import { noirVotingSchemeAbi } from "../../src/abis/NoirVotingScheme.js";
import { getChainConfig } from "../../src/addresses.js";
import {
  FIELD_MODULUS,
  NOIR_NO_WINNER,
  effectiveMinBallots,
  encryptBallot,
  noirChainStep,
  noirKeygen,
  noirPollId,
  planNoirTally,
  randomScalar,
  readNoirBallots,
  readNoirPoll,
  readTallyCursor,
  type NoirTallyParams,
} from "../../src/noir/index.js";
import { executeTallyCircuit } from "../../src/noir/prover.js";
import { proveNative, readNoirCircuit } from "../../src/noir/native.js";

const RPC = process.env.BASE_FORK_RPC_URL;
const BB = process.env.BB ?? `${process.env.HOME}/.bb/bb`;
const describeFork = RPC && existsSync(BB) ? describe : describe.skip;

const cfg = getChainConfig(8453);
const SCHEME = cfg.deployment.votingScheme;
const OWNER = getAddress("0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE");
/** A stand-in governor: `authorizeBallot` (and anything else) returns `(voter & 0xffff) + 1`. */
const GOVERNOR = getAddress("0x5c4e3e00000000000000000000000000000000a1");
const GOVERNOR_CODE: Hex = "0x60443561ffff1660010160005260206000f3";
const TOKEN = getAddress("0x5c4e3e00000000000000000000000000000000b1");
const weightOf = (voter: Address) => (BigInt(voter) & 0xffffn) + 1n;

const transport = http(RPC ?? "http://127.0.0.1:28545", { timeout: 120_000 });
const pub = createPublicClient({ chain: base, transport }) as PublicClient;
const test = createTestClient({ chain: base, mode: "anvil", transport });
const wallet = createWalletClient({ chain: base, transport });

async function as(account: Address, fn: () => Promise<Hex>): Promise<void> {
  await test.impersonateAccount({ address: account });
  await test.setBalance({ address: account, value: parseEther("1") });
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`tx ${hash} reverted`);
  await test.stopImpersonatingAccount({ address: account });
}

const write = (account: Address, functionName: string, args: readonly unknown[], address: Address = SCHEME) =>
  as(account, () =>
    wallet.writeContract({ account, address, abi: noirVotingSchemeAbi, functionName, args, chain: base } as Parameters<typeof wallet.writeContract>[0]),
  );

describeFork("NoirVotingScheme on a Base fork", () => {
  const key = noirKeygen();
  let fromBlock: bigint;

  beforeAll(async () => {
    expect(await pub.getChainId()).toBe(8453);
    fromBlock = await pub.getBlockNumber();
    const keyCount = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "keyCount" });
    await write(OWNER, "addKey", [key.pk.x, key.pk.y, `0x${"00".repeat(31)}01`]);
    await write(OWNER, "setDefaultKey", [keyCount + 1]);
    await write(OWNER, "setGovernor", [GOVERNOR, true]);
    await test.setCode({ address: GOVERNOR, bytecode: GOVERNOR_CODE });
  }, 300_000);

  it("every key pinned in the Base record is the scheme's registered key of that id", async () => {
    const pins = cfg.deployment.noir!.keys;
    expect(Object.keys(pins).length).toBeGreaterThan(0);
    for (const [id, pin] of Object.entries(pins)) {
      const [x, y] = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "keys", args: [Number(id)] });
      expect({ x, y }).toEqual(pin);
    }
  });

  it("chain step equals the deployed NoirBallotChain", async () => {
    for (let i = 0; i < 6; i++) {
      const b = { voter: getAddress(`0x${randomScalar().toString(16).slice(0, 40).padStart(40, "0")}`), weight: randomScalar() % (1n << 64n), ex: randomScalar() % FIELD_MODULUS, ey: randomScalar() % FIELD_MODULUS, c: randomScalar() % FIELD_MODULUS };
      const prev = randomScalar() % FIELD_MODULUS;
      const onChain = await pub.readContract({ address: cfg.deployment.noir!.ballotChain, abi: noirBallotChainAbi, functionName: "step", args: [prev, b.voter, b.weight, b.ex, b.ey, b.c] });
      expect(onChain).toBe(noirChainStep(prev, b));
    }
  });

  it("poll ids equal the scheme's", async () => {
    const id = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "pollId", args: [cfg.deployment.epochGovernor, TOKEN, 123n] });
    expect(id).toBe(noirPollId({ chainId: 8453, scheme: SCHEME, governor: cfg.deployment.epochGovernor, token: TOKEN, scope: 123n }));
  });

  async function runPoll(scope: bigint, optionCount: number, voters: number, outcome: boolean) {
    await write(GOVERNOR, "open", [TOKEN, scope, optionCount]);
    const ref = { scheme: SCHEME, governor: GOVERNOR, token: TOKEN, scope };
    const info = await readNoirPoll(pub, ref);
    expect(info.pk).toEqual(key.pk);
    expect(info.isOpen).toBe(true);

    const expected = new Array<bigint>(optionCount).fill(0n);
    for (let i = 0; i < voters; i++) {
      const voter = getAddress(`0x${(0x7a000000n + BigInt(i) * 7919n).toString(16).padStart(40, "0")}`);
      const choice = (i * 3) % optionCount;
      expected[choice] = expected[choice]! + weightOf(voter);
      const b = encryptBallot({ pk: info.pk, pollId: info.pollId, voter, optionCount: info.optionCount, choice });
      await as(voter, () => wallet.writeContract({ account: voter, address: SCHEME, abi: noirVotingSchemeAbi, functionName: "castBallot", args: [GOVERNOR, TOKEN, scope, b.bytes], chain: base }));
    }
    if (outcome) await write(GOVERNOR, "requestOutcome", [TOKEN, scope, 0n]);
    else await write(GOVERNOR, "requestTally", [TOKEN, scope]);

    const cursor = await readTallyCursor(pub, ref);
    const ballots = await readNoirBallots(pub, { ...ref, fromBlock });
    const params: NoirTallyParams = { pollId: info.pollId, pk: info.pk, optionCount, outcome, minCounted: 0n, minWeight: 0n, minBallots: effectiveMinBallots(0n, 1) };
    const plan = planNoirTally({ params, sk: key.sk, ballots, processed: cursor.processed, expect: { chainIn: cursor.chainIn, stateIn: cursor.stateIn, chainHead: cursor.chainHead, ballots: cursor.ballots } });
    expect(plan.counts).toEqual(expected);

    const circuit = await readNoirCircuit("tally");
    const submitter = getAddress("0x5c4e3e00000000000000000000000000000000c1");
    for (const batch of plan.batches) {
      const { witness, output } = await executeTallyCircuit(circuit, batch.inputs);
      expect(output).toEqual(batch.output);
      const proof = await proveNative(circuit, witness);
      expect(proof.publicInputs).toEqual(batch.publicInputs);
      const ok = await pub.readContract({ address: cfg.deployment.noir!.tallyVerifier, abi: [{ type: "function", name: "verify", stateMutability: "view", inputs: [{ type: "bytes" }, { type: "bytes32[]" }], outputs: [{ type: "bool" }] }] as const, functionName: "verify", args: [proof.proof, proof.publicInputs] });
      expect(ok).toBe(true);
      if (!batch.finalize) await write(submitter, "submitBatch", [GOVERNOR, TOKEN, scope, output.stateOut, proof.proof]);
      else if (plan.final.kind === "tally") await write(submitter, "submitTally", [GOVERNOR, TOKEN, scope, encodeAbiParameters([{ type: "uint64[]" }], [plan.final.counts]), proof.proof]);
      else await write(submitter, "submitOutcome", [GOVERNOR, TOKEN, scope, encodeAbiParameters([{ type: "uint256" }], [BigInt(plan.final.winner)]), proof.proof]);
    }
    return { plan, expected };
  }

  it("tallies a 34-ballot poll in two batches through the deployed verifier", async () => {
    const scope = BigInt(Date.now());
    const { plan, expected } = await runPoll(scope, 5, 34, false);
    expect(plan.batches.map((b) => b.ballots.length)).toEqual([32, 2]);
    const [isFinal, counts] = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "tallyOf", args: [GOVERNOR, TOKEN, scope] });
    expect(isFinal).toBe(true);
    expect([...counts]).toEqual(expected);
  }, 900_000);

  it("reveals only the winner of an outcome poll", async () => {
    const scope = BigInt(Date.now()) + 1n;
    const { plan } = await runPoll(scope, 3, 3, true);
    const [isFinal, winner] = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "outcomeOf", args: [GOVERNOR, TOKEN, scope] });
    expect(isFinal).toBe(true);
    expect(winner).toBe(plan.winner);
    expect(winner).not.toBe(NOIR_NO_WINNER);
  }, 900_000);
});
