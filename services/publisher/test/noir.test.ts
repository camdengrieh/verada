/**
 * The keeper's Noir tally prover against the recorded forge fixtures
 * (contracts/noir/test/fixtures/noir-voting.json, built by circuits/voting/js/fixtures.mjs with the
 * ballot program and native bb under a fixed TEST key): key loading, the poll head decode, ballot
 * log reconstruction, batching, the real tally circuit (noir_js) and, when the pinned native bb is
 * installed, a real proof with the deployed verifier's VK.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeNoirBallot, noirPollId, publicKeyOf, type NoirTallyParams, type RecordedBallot } from "@varada/sdk/noir";
import { decodeAbiParameters, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  NoirKeyError,
  NoirKeyUnavailable,
  NoirLayoutMismatch,
  BB_ENV_KEYS,
  bbEnv,
  createNativeBackend,
  createNoirPollReader,
  createNoirTallyProver,
  createRpcBallotSource,
  decodeNoirPollHead,
  formatNoirDecryptorKey,
  noirPollSlot,
  parseNoirDecryptorKeys,
  type NoirBallotSource,
  type NoirPollReader,
  type NoirPollState,
  type NoirProvingBackend,
} from "../src/keeper/noir.js";

interface FixturePoll {
  scope: number;
  optionCount: number;
  ballots: { voter: Address; weight: number; ballot: Hex }[];
  counts?: string[];
  winner?: number;
  chainOut?: Hex;
  proof?: Hex;
  publicInputs?: Hex[];
  batches?: { count: number; chainOut: Hex; stateOut?: Hex; proof: Hex; publicInputs: Hex[] }[];
}
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/noir/test/fixtures/noir-voting.json", import.meta.url)), "utf8")) as {
  chainId: number;
  scheme: Address;
  governor: Address;
  token: Address;
  pk: { x: Hex; y: Hex };
  polls: FixturePoll[];
};
/** The fixtures' fixed TEST key (circuits/voting/js/fixtures.mjs); never a real key. */
const SK = 0x0badc0ffee0ddf00d5eed5eed5eed5eed5eed5eed5eed5eed5eed5eedn;
const PK = { x: BigInt(fixture.pk.x), y: BigInt(fixture.pk.y) };
const hex32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`;
const poll = (scope: number) => fixture.polls.find((p) => p.scope === scope)!;
const recorded = (p: FixturePoll): RecordedBallot[] => p.ballots.map((b) => ({ voter: getAddress(b.voter), weight: BigInt(b.weight), ...decodeNoirBallot(b.ballot) }));
const paramsOf = (p: FixturePoll): NoirTallyParams => {
  const outcome = p.scope === 2;
  return {
    pollId: noirPollId({ chainId: fixture.chainId, scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: p.scope }),
    pk: PK,
    optionCount: p.optionCount,
    outcome,
    minCounted: outcome ? 5n : 0n,
    minWeight: 0n,
    minBallots: outcome ? 2 : 0,
  };
};
const ref = (p: FixturePoll) => ({ scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: BigInt(p.scope), outcome: p.scope === 2 });
const lower = (xs: readonly Hex[]) => xs.map((x) => x.toLowerCase());

/** The scheme's view of a fixture poll after `processed` ballots were proven. */
function stateOf(p: FixturePoll, processed = 0): NoirPollState {
  const params = paramsOf(p);
  const batch = p.batches?.[processed / 32 - 1];
  return {
    ...params,
    keyId: 1,
    opened: true,
    isClosed: true,
    isFinal: false,
    ballots: p.ballots.length,
    processed,
    chainIn: processed === 0 ? params.pollId : BigInt(batch!.chainOut),
    stateIn: processed === 0 ? 0n : BigInt(batch!.stateOut!),
    chainHead: BigInt(p.chainOut ?? p.batches!.at(-1)!.chainOut),
  };
}

const readerOf = (st: () => NoirPollState): NoirPollReader => ({ poll: async () => st() });
const sourceOf = (p: FixturePoll, opts: { broken?: boolean } = {}): NoirBallotSource & { refreshes: number } => {
  const src = {
    refreshes: 0,
    async ballots(_ref: unknown, o: { refresh?: boolean } = {}) {
      if (o.refresh) src.refreshes++;
      const all = recorded(p);
      // A source that lost a log until it is refreshed.
      return opts.broken && src.refreshes === 0 ? all.slice(1) : all;
    },
  };
  return src;
};

/** Real tally circuit (noir_js), with the fixture's recorded proof standing in for bb. */
function fixtureBackend(proofs: { proof: Hex; publicInputs: Hex[] }[]): NoirProvingBackend & { proved: number } {
  const native = createNativeBackend({ bb: "/nonexistent/bb" });
  const b = {
    proved: 0,
    execute: native.execute,
    async prove() {
      return proofs[b.proved++]!;
    },
  };
  return b;
}

describe("noir decryptor key", () => {
  const pk = publicKeyOf(SK);
  it("reads the keygen JSON, key lists and bare scalars", () => {
    const json = formatNoirDecryptorKey({ sk: SK, pk }, { chainId: 8453, keyId: 1 });
    expect(parseNoirDecryptorKeys(json)).toEqual([{ sk: SK, pk, keyId: 1 }]);
    expect(parseNoirDecryptorKeys(hex32(SK))).toEqual([{ sk: SK, pk }]);
    expect(parseNoirDecryptorKeys(JSON.stringify(hex32(SK)))).toEqual([{ sk: SK, pk }]);
    expect(parseNoirDecryptorKeys(JSON.stringify({ keys: [{ secretKey: SK.toString(), keyId: "2" }, { sk: "0x05" }] }))).toEqual([
      { sk: SK, pk, keyId: 2 },
      { sk: 5n, pk: publicKeyOf(5n) },
    ]);
    expect(parseNoirDecryptorKeys(JSON.stringify([{ privateKey: hex32(SK), publicKey: { x: hex32(pk.x), y: hex32(pk.y) } }]))).toEqual([{ sk: SK, pk }]);
    // `noir-key secret-json --append` (rotation overlap) stores the field as comma-separated scalars.
    expect(parseNoirDecryptorKeys(`${hex32(SK)},${hex32(5n)}`)).toEqual([
      { sk: SK, pk },
      { sk: 5n, pk: publicKeyOf(5n) },
    ]);
    expect(parseNoirDecryptorKeys(` ${hex32(SK)} , 5 `)).toEqual([{ sk: SK, pk }, { sk: 5n, pk: publicKeyOf(5n) }]);
  });

  it("rejects malformed or mismatched keys without echoing them", () => {
    const secret = hex32(SK);
    const bad = [
      "",
      "not json",
      JSON.stringify({ pk: { x: "0x1", y: "0x2" } }),
      JSON.stringify({ sk: secret, pk: { x: hex32(pk.x), y: hex32(pk.y + 1n) } }),
      JSON.stringify({ sk: "0x0" }),
      JSON.stringify({ sk: `0x${"ff".repeat(32)}` }),
      JSON.stringify({ keys: [] }),
    ];
    for (const raw of bad) {
      let err: unknown;
      try {
        parseNoirDecryptorKeys(raw);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NoirKeyError);
      expect(String((err as Error).message)).not.toContain(secret.slice(2, 20));
    }
  });
});

describe("noir poll head", () => {
  it("decodes the packed Poll head (slots 0 and 1)", () => {
    // optionCount 5, opened, closed, outcomeOnly, winner 255, keyId 3, ballotCount 40, counted 7,
    // processed 32, minBallots 2 | minCounted 10_000_000, minWeight 1.
    const s0 =
      5n | (1n << 8n) | (1n << 16n) | (1n << 32n) | (255n << 40n) | (3n << 48n) | (40n << 80n) | (7n << 112n) | (32n << 144n) | (2n << 176n);
    const s1 = 10_000_000n | (1n << 64n);
    expect(decodeNoirPollHead(s0, s1)).toEqual({
      optionCount: 5,
      opened: true,
      closed: true,
      isFinal: false,
      outcomeOnly: true,
      winner: 255,
      keyId: 3,
      ballotCount: 40,
      counted: 7,
      processed: 32,
      minBallots: 2,
      minCounted: 10_000_000n,
      minWeight: 1n,
    });
  });

  it("reads a poll and refuses a storage layout that disagrees with the views", async () => {
    const st = stateOf(poll(2));
    const s0 = 3n | (1n << 8n) | (1n << 16n) | (1n << 32n) | (255n << 40n) | (1n << 48n) | (3n << 80n) | (2n << 112n) | (0n << 144n) | (2n << 176n);
    const s1 = 5n;
    const slot = noirPollSlot(fixture.governor, fixture.token, 2n);
    let keyId = 1;
    const client = {
      async readContract({ functionName }: { functionName: string }) {
        switch (functionName) {
          case "tallyCursor":
            return [keyId, 3, 0, st.pollId, 0n, st.chainHead];
          case "pollId":
            return st.pollId;
          case "optionCountOf":
            return 3;
          case "isClosed":
            return true;
          case "keys":
            return [PK.x, PK.y];
        }
        throw new Error(functionName);
      },
      async getStorageAt({ slot: s }: { slot: Hex }) {
        if (BigInt(s) === slot) return toHex(s0, { size: 32 });
        if (BigInt(s) === slot + 1n) return toHex(s1, { size: 32 });
        return toHex(0n, { size: 32 });
      },
    };
    const reader = createNoirPollReader(client as never);
    const r = await reader.poll({ scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 2n });
    expect(r).toMatchObject({ outcome: true, minCounted: 5n, minWeight: 0n, minBallots: 2, optionCount: 3, keyId: 1, ballots: 3, pk: PK });
    keyId = 2;
    await expect(reader.poll({ scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 2n })).rejects.toBeInstanceOf(NoirLayoutMismatch);
  });
});

describe("noir ballot logs", () => {
  it("pairs BallotCast with BallotCiphertext across chunks and polls, and refreshes one poll", async () => {
    const p = poll(1);
    const ballots = recorded(p);
    const other = getAddress("0x00000000000000000000000000000000000000aa");
    // Two polls interleaved over blocks 100..105, one ballot per transaction.
    const logs = ballots.flatMap((b, i) => {
      const tx = keccak256(toHex(`tx-${i}`));
      const common = { governor: fixture.governor, token: i % 2 === 0 ? fixture.token : other, scope: BigInt(p.scope) };
      const index = BigInt(Math.floor(i / 2));
      return [
        { block: 100n + BigInt(i), transactionHash: tx, logIndex: 4, eventName: "BallotCast", args: { ...common, voter: b.voter, weight: b.weight } },
        { block: 100n + BigInt(i), transactionHash: tx, logIndex: 5, eventName: "BallotCiphertext", args: { ...common, index, ex: b.ex, ey: b.ey, c: b.c } },
      ];
    });
    const calls: { from: bigint; to: bigint; filtered: boolean }[] = [];
    const client = {
      getBlockNumber: async () => 105n,
      async getContractEvents(q: { eventName: string; fromBlock: bigint; toBlock: bigint; args?: { token: Address } }) {
        calls.push({ from: q.fromBlock, to: q.toBlock, filtered: Boolean(q.args) });
        return logs.filter((l) => l.eventName === q.eventName && l.block >= q.fromBlock && l.block <= q.toBlock && (!q.args || l.args.token === q.args.token));
      },
    };
    const src = createRpcBallotSource(client as never, fixture.scheme, { fromBlock: 100n, chunk: 4n });
    const want = ballots.filter((_, i) => i % 2 === 0);
    expect(await src.ballots({ scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 1n })).toEqual(want);
    expect(await src.ballots({ scheme: fixture.scheme, governor: fixture.governor, token: other, scope: 1n })).toEqual(ballots.filter((_, i) => i % 2 === 1));
    // Scanned once (blocks 100-103, 104-105, both events): the second poll cost no request.
    expect(calls.map((c) => [c.from, c.to])).toEqual([[100n, 103n], [100n, 103n], [104n, 105n], [104n, 105n]]);
    expect(await src.ballots({ scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 1n }, { refresh: true })).toEqual(want);
    expect(calls.slice(4).every((c) => c.filtered)).toBe(true);
  });

  it("keeps the incremental scan `confirmations` blocks below the head; a refresh reads to the head", async () => {
    const p = poll(1);
    const ballots = recorded(p).slice(0, 3);
    // One ballot per block, 100..102; the head is 103.
    const logs = ballots.flatMap((b, i) => {
      const tx = keccak256(toHex(`c-${i}`));
      const common = { governor: fixture.governor, token: fixture.token, scope: BigInt(p.scope) };
      return [
        { block: 100n + BigInt(i), transactionHash: tx, logIndex: 0, eventName: "BallotCast", args: { ...common, voter: b.voter, weight: b.weight } },
        { block: 100n + BigInt(i), transactionHash: tx, logIndex: 1, eventName: "BallotCiphertext", args: { ...common, index: BigInt(i), ex: b.ex, ey: b.ey, c: b.c } },
      ];
    });
    let head = 103n;
    const calls: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => head,
      async getContractEvents(q: { eventName: string; fromBlock: bigint; toBlock: bigint }) {
        calls.push([q.fromBlock, q.toBlock]);
        return logs.filter((l) => l.eventName === q.eventName && l.block >= q.fromBlock && l.block <= q.toBlock);
      },
    };
    const ref = { scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 1n };
    const src = createRpcBallotSource(client as never, fixture.scheme, { fromBlock: 100n, chunk: 100n, confirmations: 2n });
    // Blocks 100..101 only: the ballot of block 102 is within 2 blocks of the head.
    expect(await src.ballots(ref)).toEqual(ballots.slice(0, 2));
    expect(calls.every(([, to]) => to === 101n)).toBe(true);
    // A refresh reads to the head (the prover checks its ballots against the on-chain chain head).
    expect(await src.ballots(ref, { refresh: true })).toEqual(ballots);
    expect(calls.at(-1)).toEqual([100n, 103n]);
    // Two more blocks: the scan moves on from 102 and the poll keeps all three.
    head = 105n;
    calls.length = 0;
    expect(await src.ballots(ref)).toEqual(ballots);
    expect(calls).toEqual([[102n, 103n], [102n, 103n]]);
    // A head below the margin scans nothing.
    const early = createRpcBallotSource({ getBlockNumber: async () => 1n, getContractEvents: async () => { throw new Error("no scan"); } } as never, fixture.scheme, { confirmations: 5n });
    expect(await early.ballots(ref)).toEqual([]);
    expect(() => createRpcBallotSource(client as never, fixture.scheme, { confirmations: -1n })).toThrow(RangeError);
  });
});

describe("native bb environment", () => {
  it("starts bb with PATH, HOME and temp dirs only, never the keeper's secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-env-"));
    const dump = join(dir, "env.txt");
    const fake = join(dir, "bb");
    writeFileSync(fake, `#!/bin/sh\nenv > "${dump}"\necho 0.0.0\n`, { mode: 0o755 });
    const saved = { k: process.env.KEEPER_PRIVATE_KEY, n: process.env.NOIR_DECRYPTOR_KEY };
    process.env.KEEPER_PRIVATE_KEY = `0x${"7e".repeat(32)}`;
    process.env.NOIR_DECRYPTOR_KEY = "0x5ec7e7";
    try {
      await expect(createNativeBackend({ bb: fake, bbVersion: "9.9.9" }).init!()).rejects.toThrow(/bb is 0\.0\.0/);
    } finally {
      if (saved.k === undefined) delete process.env.KEEPER_PRIVATE_KEY;
      else process.env.KEEPER_PRIVATE_KEY = saved.k;
      if (saved.n === undefined) delete process.env.NOIR_DECRYPTOR_KEY;
      else process.env.NOIR_DECRYPTOR_KEY = saved.n;
    }
    const seen = readFileSync(dump, "utf8");
    expect(seen).not.toContain("KEEPER_PRIVATE_KEY");
    expect(seen).not.toContain("NOIR_DECRYPTOR_KEY");
    expect(seen).not.toContain("5ec7e7");
    expect(seen).toContain(`PATH=${process.env.PATH}`);
    const names = seen.split("\n").filter(Boolean).map((l) => l.split("=")[0]!);
    // The shell adds a few of its own (PWD, SHLVL, _); everything else came from the allowlist.
    for (const n of names) expect([...BB_ENV_KEYS, "PWD", "OLDPWD", "SHLVL", "_"]).toContain(n);
    expect(bbEnv({ PATH: "/bin", HOME: "/h", KEEPER_PRIVATE_KEY: "x", BB: "/usr/local/bin/bb" })).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("noir tally prover (fixtures)", () => {
  it("proves poll A (tally) into the exact submitTally the fixture proof verifies", async () => {
    const p = poll(1);
    const backend = fixtureBackend([{ proof: p.proof!, publicInputs: p.publicInputs! }]);
    const prover = createNoirTallyProver({ reader: readerOf(() => stateOf(p)), ballots: sourceOf(p), keys: [{ sk: SK, pk: PK }], backend });
    const r = await prover.next(ref(p));
    expect(r.action.kind).toBe("submitTally");
    if (r.action.kind !== "submitTally") throw new Error();
    const [counts] = decodeAbiParameters([{ type: "uint64[]" }], r.action.cleartexts);
    expect(counts).toEqual(p.counts!.map(BigInt));
    expect(r.action.proof).toBe(p.proof);
    expect(r).toMatchObject({ batch: 0, batches: 1, ballots: 6, batchBallots: 6 });
    expect(await prover.plan(ref(p))).toEqual({ next: "submitTally", batches: 1, remainingBatches: 1, ballots: 6, keyId: 1 });
  });

  it("proves poll B (outcome) revealing only the winner", async () => {
    const p = poll(2);
    const prover = createNoirTallyProver({ reader: readerOf(() => stateOf(p)), ballots: sourceOf(p), keys: [{ sk: SK, pk: PK }], backend: fixtureBackend([{ proof: p.proof!, publicInputs: p.publicInputs! }]) });
    const r = await prover.next(ref(p));
    expect(r.action).toMatchObject({ kind: "submitOutcome", cleartexts: hex32(BigInt(p.winner!)) });
  });

  it("proves poll C batch by batch (submitBatch at the checkpoint, then submitTally) and resumes", { timeout: 30_000 }, async () => {
    const p = poll(3);
    let processed = 0;
    const backend = fixtureBackend(p.batches!.map((b) => ({ proof: b.proof, publicInputs: b.publicInputs })));
    const prover = createNoirTallyProver({ reader: readerOf(() => stateOf(p, processed)), ballots: sourceOf(p), keys: [{ sk: SK, pk: PK }], backend });
    const first = await prover.next(ref(p));
    expect(first.action).toMatchObject({ kind: "submitBatch", stateOut: BigInt(p.batches![0]!.stateOut!) });
    expect(first).toMatchObject({ batch: 0, batches: 2, batchBallots: 32 });
    processed = 32;
    const second = await prover.next(ref(p));
    expect(second).toMatchObject({ batch: 1, batchBallots: 8 });
    if (second.action.kind !== "submitTally") throw new Error(second.action.kind);
    expect(decodeAbiParameters([{ type: "uint64[]" }], second.action.cleartexts)[0]).toEqual(p.counts!.map(BigInt));
  });

  it("rereads the logs once when they do not rebuild the chain head", async () => {
    const p = poll(1);
    const src = sourceOf(p, { broken: true });
    const prover = createNoirTallyProver({ reader: readerOf(() => stateOf(p)), ballots: src, keys: [{ sk: SK, pk: PK }], backend: fixtureBackend([{ proof: p.proof!, publicInputs: p.publicInputs! }]) });
    await expect(prover.next(ref(p))).resolves.toMatchObject({ action: { kind: "submitTally" } });
    expect(src.refreshes).toBe(1);
  });

  it("refuses a wrong key, an open or final poll, a mismatched proof and a kind mismatch", async () => {
    const p = poll(1);
    const mk = (st: Partial<NoirPollState>, keys = [{ sk: SK, pk: PK }], proofs = [{ proof: p.proof!, publicInputs: p.publicInputs! }]) =>
      createNoirTallyProver({ reader: readerOf(() => ({ ...stateOf(p), ...st })), ballots: sourceOf(p), keys, backend: fixtureBackend(proofs) });
    await expect(mk({}, [{ sk: 5n, pk: publicKeyOf(5n) }]).next(ref(p))).rejects.toBeInstanceOf(NoirKeyUnavailable);
    await expect(mk({ isClosed: false }).next(ref(p))).rejects.toThrow(/not closed/);
    await expect(mk({ isFinal: true }).next(ref(p))).rejects.toThrow(/already final/);
    await expect(mk({ outcome: true }).next(ref(p))).rejects.toThrow(/outcome/);
    await expect(mk({ chainHead: 1n }).next(ref(p))).rejects.toThrow(/chain head/);
    const wrongPi = [...p.publicInputs!];
    wrongPi[46] = hex32(1n);
    await expect(mk({}, undefined, [{ proof: p.proof!, publicInputs: wrongPi }]).next(ref(p))).rejects.toThrow(/public inputs differ/);
  });
});

const BB = process.env.BB ?? `${process.env.HOME}/.bb/bb`;
describe.skipIf(!existsSync(BB))("noir tally prover (native bb)", () => {
  it("checks the pinned toolchain and proves poll A with the deployed verifier's public inputs", async () => {
    const backend = createNativeBackend({ bb: BB });
    expect(await backend.init!()).toMatchObject({ vkHash: "0x294cc5967f22953cc294a0606ef4b51b1912126d77b0884beeebd9e6e1c8cc3e" });
    const p = poll(1);
    const prover = createNoirTallyProver({ reader: readerOf(() => stateOf(p)), ballots: sourceOf(p), keys: [{ sk: SK, pk: PK }], backend });
    const r = await prover.next(ref(p));
    expect(r.action.kind).toBe("submitTally");
    expect(r.proveMs).toBeGreaterThan(0);
    // A ZK proof differs every time; its public inputs are the fixture's (checked inside `next`).
    expect(lower([r.action.proof]).length).toBe(1);
    await expect(createNativeBackend({ bb: BB, vkHash: `0x${"00".repeat(32)}` }).init!()).rejects.toThrow(/VK hash/);
    await expect(createNativeBackend({ bb: BB, bbVersion: "0.0.0" }).init!()).rejects.toThrow(/bb is/);
  }, 120_000);
});
