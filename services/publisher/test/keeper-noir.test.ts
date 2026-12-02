/**
 * The keeper driving Noir polls (Base) and the fee path upkeep, over the in-memory governors of
 * keeper-fakes.ts: an epoch on the Noir scheme is closed, proven batch by batch, submitted and
 * finalized; dry runs plan without proving; references are synced only when they would move and
 * live buckets are retried and flushed past their threshold.
 */
import { decodeAbiParameters, encodeAbiParameters, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { Backoff } from "../src/keeper/backoff.js";
import { KeeperRevert, type ChainWriter, type KeeperAction, type PoolKeyArg } from "../src/keeper/chain.js";
import { createKeeper, type KeeperDeps } from "../src/keeper/keeper.js";
import type { NoirSubmission, NoirTallyProver } from "../src/keeper/noir.js";
import { createUpkeep, flushDue, poolIdOf, referenceDue } from "../src/keeper/upkeep.js";
import { collectLogs, EG, FakeChain, KEEPER, TG, token } from "./keeper-fakes.js";

const NOIR = getAddress("0x3371fd6226d48fdd7dc7fa51849386e9933861ff");
const T1 = token(1);
const NOIR_PROOF = "0xbeef" as Hex;

/** A Noir poll's proving state: ballots, and the batches proven so far. */
class FakeNoirPolls {
  processed = new Map<string, number>();
  constructor(
    readonly chain: FakeChain,
    readonly ballots: number,
    readonly counts: bigint[],
  ) {}
  key = (t: Address, scope: bigint) => `${t}:${scope}`.toLowerCase();
  prover(): NoirTallyProver & { calls: number; plans: number } {
    const self = this;
    const p = {
      calls: 0,
      plans: 0,
      async init() {
        return { keys: 1 };
      },
      async plan(poll: { token: Address; scope: bigint }) {
        p.plans++;
        const done = self.processed.get(self.key(poll.token, poll.scope)) ?? 0;
        const batches = Math.ceil(self.ballots / 32);
        return { next: self.ballots - done > 32 ? ("submitBatch" as const) : ("submitTally" as const), batches, remainingBatches: batches - done / 32, ballots: self.ballots, keyId: 1 };
      },
      async next(poll: { scheme: Address; governor: Address; token: Address; scope: bigint }): Promise<NoirSubmission> {
        p.calls++;
        const done = self.processed.get(self.key(poll.token, poll.scope)) ?? 0;
        const base = { batch: done / 32, batches: Math.ceil(self.ballots / 32), ballots: self.ballots, executeMs: 5, proveMs: 400 };
        if (self.ballots - done > 32) return { ...base, batchBallots: 32, action: { kind: "submitBatch", ...poll, stateOut: 7n, proof: NOIR_PROOF } };
        return { ...base, batchBallots: self.ballots - done, action: { kind: "submitTally", ...poll, cleartexts: encodeAbiParameters([{ type: "uint64[]" }], [self.counts]), proof: NOIR_PROOF } };
      },
    };
    return p;
  }
  /** The chain's writer, with the Noir scheme's submissions applied here. */
  writer(): ChainWriter & { sent: KeeperAction[] } {
    const inner = this.chain.writer();
    const sent: KeeperAction[] = [];
    const self = this;
    const check = (a: KeeperAction) => {
      if ((a.kind !== "submitBatch" && a.kind !== "submitTally") || a.scheme !== NOIR) return false;
      const poll = this.chain.pollOf(a.governor, a.token, a.scope);
      if (!poll?.closed) throw new KeeperRevert("PollNotClosed", "would revert");
      if (poll.isFinal) throw new KeeperRevert("TallyAlreadyFinal", "would revert");
      if (a.proof !== NOIR_PROOF) throw new KeeperRevert("InvalidTallyProof", "would revert");
      const done = this.processed.get(this.key(a.token, a.scope)) ?? 0;
      if (a.kind === "submitBatch" && this.ballots - done <= 32) throw new KeeperRevert("BatchMismatch", "would revert");
      if (a.kind === "submitTally" && this.ballots - done > 32) throw new KeeperRevert("InvalidTallyProof", "would revert");
      return true;
    };
    return {
      account: KEEPER,
      sent,
      async estimate(a) {
        if (check(a)) return 2_600_000n;
        return inner.estimate(a);
      },
      async send(a, gas) {
        if (!check(a)) {
          const r = await inner.send(a, gas);
          sent.push(a);
          return r;
        }
        sent.push(a);
        if (a.kind !== "submitBatch" && a.kind !== "submitTally") throw new Error("unreachable");
        const k = self.key(a.token, a.scope);
        if (a.kind === "submitBatch") self.processed.set(k, (self.processed.get(k) ?? 0) + 32);
        else {
          const poll = self.chain.pollOf(a.governor, a.token, a.scope)!;
          poll.isFinal = true;
          poll.counts = [...decodeAbiParameters([{ type: "uint64[]" }], a.cleartexts)[0]];
        }
        return { hash: keccak256(toHex(sent.length)), status: "success", gasUsed: 2_590_000n };
      },
    };
  }
}

function setup(opts: { ballots?: number; dryRun?: boolean; deps?: Partial<KeeperDeps> } = {}) {
  const chain = new FakeChain().register(T1);
  chain.openEpoch(T1, 9n, 40n, [0n, 0n], NOIR);
  const polls = new FakeNoirPolls(chain, opts.ballots ?? 40, [123n, 456n]);
  const prover = polls.prover();
  const writer = polls.writer();
  const { logs, log } = collectLogs();
  const keeper = createKeeper({
    reader: chain.reader(),
    writer,
    tokens: async () => [T1],
    epochGovernor: EG,
    takeoverGovernor: TG,
    noir: { scheme: NOIR, prover },
    dryRun: opts.dryRun ?? false,
    maxTxPerRun: 10,
    lookbackEpochs: 1,
    log,
    backoff: new Backoff({ baseMs: 60_000, now: () => 0 }),
    ...opts.deps,
  });
  return { chain, polls, prover, writer, keeper, logs };
}

describe("keeper on a Noir chain", () => {
  it("closes, proves two batches, submits the tally and finalizes in one run", async () => {
    const { writer, keeper, chain, logs } = setup();
    const s = await keeper.run();
    expect(writer.sent.map((a) => a.kind)).toEqual(["closeEpoch", "submitBatch", "submitTally", "finalizeEpoch"]);
    expect(chain.epochOf(T1, 9n).finalized).toBe(true);
    expect(s).toMatchObject({ proofs: 2, proveMs: 800, decrypted: 1, txs: 4, failed: 0 });
    const proven = logs.filter((l) => l.msg === "noir tally batch proven").map((l) => l.data);
    expect(proven).toEqual([
      expect.objectContaining({ tx: "submitBatch", batch: 0, batches: 2, batchBallots: 32, proveMs: 400 }),
      expect.objectContaining({ tx: "submitTally", batch: 1, batches: 2, batchBallots: 8 }),
    ]);
    // Never a count or a choice in the logs.
    expect(JSON.stringify(logs, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(/"(123|456)"/);
  });

  it("plans without proving or sending in a dry run", async () => {
    const { writer, keeper, chain, prover, logs } = setup({ dryRun: true });
    chain.epochOf(T1, 9n).closed = true;
    chain.pollOf(EG, T1, 9n)!.closed = true;
    await keeper.run();
    expect(writer.sent).toEqual([]);
    expect(prover.calls).toBe(0);
    expect(prover.plans).toBe(1);
    expect(logs.find((l) => l.msg === "keeper dry run")?.data).toMatchObject({ tx: "submitBatch", batches: 2, remainingBatches: 2, ballots: 40, note: "proving skipped in dry run" });
  });

  it("backs off a failed proof (logged as a prove step) and leaves Zama polls alone", async () => {
    const { writer, keeper, logs } = setup({
      deps: {
        noir: {
          scheme: NOIR,
          prover: {
            init: async () => ({ keys: 1 }),
            plan: async () => {
              throw new Error("x");
            },
            next: async () => {
              throw new Error("bb timed out");
            },
          },
        },
      },
    });
    const s = await keeper.run();
    expect(writer.sent.map((a) => a.kind)).toEqual(["closeEpoch"]);
    expect(s.failed).toBe(1);
    expect(logs.find((l) => l.msg === "keeper step failed")?.data).toMatchObject({ op: "prove", error: "Error: bb timed out" });
  });
});

// ------------------------------------------------------------------ upkeep

const CONSOLIDATOR = getAddress("0x00000000000000000000000000000000000000c5");
const REGISTRY = getAddress("0x00000000000000000000000000000000000000c6");
const HOOK = getAddress("0x00000000000000000000000000000000000000c7");
const VAULT = getAddress("0x00000000000000000000000000000000000000c8");
const WETH = getAddress("0x4200000000000000000000000000000000000006");
const USDC = getAddress("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
const KEY: PoolKeyArg = { currency0: WETH, currency1: USDC, fee: 500, tickSpacing: 0, hooks: "0x0000000000000000000000000000000000000000" };
const CAUSE = keccak256(toHex("cause"));

describe("reference and flush rules", () => {
  const r = { tick: 100, updatedAt: 1_000n, set: true, anchor: 100, anchoredAt: 1_000n };
  it("syncs a reference that would move: at a full step, or after the max age", () => {
    const h = 3_600n;
    // A full (capped) step as soon as the minimum interval passed.
    expect(referenceDue(r, 250, 1_000n + h, undefined, 150)).toEqual({ due: true, reason: "reference behind spot (full step)" });
    // A partial step waits for more time (a bigger step), up to the max age.
    expect(referenceDue(r, 105, 1_000n + h, undefined, 150)).toEqual({ due: false, reason: "waiting for a larger step" });
    expect(referenceDue(r, 105, 1_000n + 6n * h, undefined, 150)).toEqual({ due: true, reason: "reference behind spot" });
    expect(referenceDue(r, 250, 1_000n + 60n, undefined, 150).due).toBe(false);
    expect(referenceDue(r, 100, 1_000n + 10n * 86_400n)).toEqual({ due: false, reason: "reference at spot" });
    expect(referenceDue({ ...r, anchor: 90 }, 100, 1_000n + 86_400n)).toEqual({ due: true, reason: "anchor behind reference" });
    expect(referenceDue({ ...r, set: false }, 105, 99_999n).due).toBe(false);
  });
  it("flushes at the threshold, any credit for a zero threshold", () => {
    expect(flushDue(0n, 0n)).toBe(false);
    expect(flushDue(1n, 0n)).toBe(true);
    expect(flushDue(9n, 10n)).toBe(false);
    expect(flushDue(10n, 10n)).toBe(true);
  });
});

describe("keeper upkeep", () => {
  function fakeClient(state: { refTick: number; spotTick: number; updatedAt: bigint; held: bigint; pending: bigint; threshold: bigint; now: bigint }) {
    const logsAsked: [bigint, bigint][] = [];
    return {
      logsAsked,
      async readContract({ functionName, args }: { functionName: string; args: readonly unknown[] }) {
        switch (functionName) {
          case "quoteAssetCount":
            return 1n;
          case "quoteAssetAt":
            return WETH;
          case "routeToOf":
            return args[1] === 0 ? [KEY] : [];
          case "references":
            return [state.refTick, state.updatedAt, true, state.refTick, state.updatedAt];
          case "heldRaw":
            return state.held;
          case "pendingOf":
            return [state.pending, 0];
          case "thresholdOf":
            return state.threshold;
          case "maxDeviationTicks":
            return 1_500n;
        }
        throw new Error(functionName);
      },
      async simulateContract() {
        return { result: state.refTick + Math.sign(state.spotTick - state.refTick) * 150 };
      },
      getBlock: async () => ({ timestamp: state.now }),
      getBlockNumber: async () => 200n,
      async getContractEvents(q: { fromBlock: bigint; toBlock: bigint }) {
        logsAsked.push([q.fromBlock, q.toBlock]);
        return q.fromBlock <= 150n && q.toBlock >= 150n ? [{ args: { token: T1, causeId: CAUSE } }] : [];
      },
    };
  }

  it("syncs a lagging reference, retries held live fees and flushes past threshold", async () => {
    const state = { refTick: 100, spotTick: 400, updatedAt: 0n, held: 5n, pending: 2_000_000n, threshold: 1_000_000n, now: 10_000n };
    const client = fakeClient(state);
    const upkeep = createUpkeep({ client: client as never, log: () => {}, consolidator: CONSOLIDATOR, quoteRegistry: REGISTRY, liveHook: HOOK, liveVault: VAULT, fromBlock: 100n, logChunk: 60n });
    const sent: KeeperAction[] = [];
    const chain = new FakeChain();
    const writer: ChainWriter = {
      account: KEEPER,
      estimate: async () => 100_000n,
      async send(a) {
        sent.push(a);
        if (a.kind === "syncReference") state.updatedAt = state.now;
        if (a.kind === "retryHeld") state.held = 0n;
        if (a.kind === "flushLive") state.pending = 0n;
        return { hash: keccak256(toHex(sent.length)), status: "success", gasUsed: 50_000n };
      },
    };
    const { log } = collectLogs();
    const keeper = createKeeper({ reader: chain.reader(), writer, tokens: async () => [], epochGovernor: EG, takeoverGovernor: TG, upkeep, dryRun: false, maxTxPerRun: 10, lookbackEpochs: 1, log });
    const s = await keeper.run();
    expect(sent).toEqual([
      { kind: "syncReference", consolidator: CONSOLIDATOR, poolId: poolIdOf(KEY), key: KEY },
      { kind: "retryHeld", hook: HOOK, token: T1, causeId: CAUSE, amount: 5n },
      { kind: "flushLive", vault: VAULT, token: T1, causeId: CAUSE },
    ]);
    expect(s.upkeepChecked).toBe(3);
    expect(client.logsAsked).toEqual([[100n, 159n], [160n, 200n]]);
    // Next run: synced an instant ago, nothing held or pending; the log scan resumes after 200.
    sent.length = 0;
    await keeper.run();
    expect(sent).toEqual([]);
    expect(client.logsAsked.length).toBe(2);
  });

  it("computes the pool id the consolidator keys references by", () => {
    expect(poolIdOf(KEY)).toBe(keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [WETH, USDC, 500, 0, KEY.hooks])));
  });
});
