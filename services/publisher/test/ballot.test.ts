import { buildReport, pickProof, type BuiltRegion } from "@varada/curator";
import { BUCKET_COUNT, bucketId, categoryMaskOf, causeIdOfOrg, curatedQuotas, drawIndex, planBallot, planRotation, regionMaskOf } from "@varada/sdk";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { Backoff, defaultBackoffMaxMs } from "../src/keeper/backoff.js";
import {
  CatalogMismatch,
  createBallotPreparer,
  CuratedPicksUnavailable,
  type BallotReader,
  type CatalogEntrySource,
  type PickSource,
} from "../src/keeper/ballot.js";
import { createKeeper } from "../src/keeper/keeper.js";
import { collectLogs, EG, FakeChain, TG, token, ZAMA } from "./keeper-fakes.js";

const T1 = token(1);
const ROOT = `0x${"ab".repeat(32)}` as Hex;
const HUNGER_AF = bucketId(2, 0);
const sizes = Array.from({ length: BUCKET_COUNT }, () => 0);
sizes[HUNGER_AF] = 40;
const focus = { categoryMask: categoryMaskOf(["hunger"]), regionMask: regionMaskOf(["africa"]) };
const orgAt = (b: number, i: number) => `0x${b.toString(16).padStart(4, "0")}${i.toString(16).padStart(60, "0")}` as Hex;

function reader(chain: FakeChain, over: Partial<BallotReader> = {}): BallotReader & { blockedReads: number } {
  const r = {
    blockedReads: 0,
    isPrepared: async (t: Address, e: bigint) => chain.prepared.has(`${t}:${e}`.toLowerCase()),
    poolOf: async () => ({ version: 1, poolSize: 40n }),
    pinned: async () => [] as Hex[],
    ballotSize: async () => 32,
    focusOf: async () => focus,
    bucketSizes: async () => sizes,
    catalogRoot: async () => ROOT,
    async isBlocked() {
      r.blockedReads++;
      return false;
    },
    ...over,
  };
  return r;
}

function entries(root = ROOT): CatalogEntrySource & { calls: number } {
  const src = {
    calls: 0,
    async entries(at: { bucket: number; index: number }[]) {
      src.calls++;
      if (at.length > 100) throw new Error("batch too large");
      return { root, items: at.map((e) => ({ ...e, orgId: orgAt(e.bucket, e.index), proof: [ROOT] })) };
    },
  };
  return src;
}

describe("ballot preparer", () => {
  it("prepares with exactly the governor's rotation draws and their proofs", async () => {
    const chain = new FakeChain();
    const p = createBallotPreparer({ reader: reader(chain), entries: entries() });
    const step = await p.plan(T1, 10n);
    expect(step.type).toBe("send");
    if (step.type !== "send" || step.action.kind !== "prepareBallot") throw new Error("no prepare");
    const expected = await planRotation(
      { token: T1, epoch: 10n, version: 1, bucketSizes: sizes, ...focus, pinned: [], ballotSize: 32 },
      { entryAt: async (b, i) => orgAt(b, i), isBlocked: async () => false },
    );
    expect(step.action.draws.map((d) => d.orgId)).toEqual(expected.draws.map((d) => d.orgId));
    expect(step.action.draws[0]!.orgId).toBe(orgAt(HUNGER_AF, drawIndex(T1, 10n, 1, 0, 40)));
    expect(step.action.draws.every((d) => d.proof.length === 1)).toBe(true);
  });

  it("plans each token at its own ballot size (ballotSizeFor), not a fixed 32", async () => {
    const chain = new FakeChain();
    const T2 = token(2);
    const asked: string[] = [];
    const ballotSize = async (t: Address, e: bigint) => {
      asked.push(`${t}:${e}`);
      return t === T1 ? 3 : 32;
    };
    const p = createBallotPreparer({ reader: reader(chain, { ballotSize }), entries: entries() });
    for (const [t, size] of [
      [T1, 3],
      [T2, 32],
    ] as const) {
      const step = await p.plan(t, 10n);
      if (step.type !== "send" || step.action.kind !== "prepareBallot") throw new Error("no prepare");
      const expected = await planRotation(
        { token: t, epoch: 10n, version: 1, bucketSizes: sizes, ...focus, pinned: [], ballotSize: size },
        { entryAt: async (b, i) => orgAt(b, i), isBlocked: async () => false },
      );
      expect(expected.options).toHaveLength(size);
      expect(step.action.draws.map((d) => d.orgId)).toEqual(expected.draws.map((d) => d.orgId));
    }
    expect(asked).toEqual([`${T1}:10`, `${T2}:10`]);

    // Five pins on a ballot of three: the first three fill it, so it opens without draws.
    const pins = Array.from({ length: 5 }, (_, i) => causeIdOfOrg(orgAt(HUNGER_AF, i)));
    const full = createBallotPreparer({ reader: reader(chain, { pinned: async () => pins, ballotSize }), entries: entries() });
    expect(await full.plan(T1, 10n)).toEqual({ type: "send", action: { kind: "openEpoch", token: T1, epoch: 10n } });
  });

  it("opens ballots that need no draws with openEpoch, since nobody can vote before the epoch is opened", async () => {
    const chain = new FakeChain();
    const open = { type: "send", action: { kind: "openEpoch", token: T1, epoch: 10n } };
    const pins = Array.from({ length: 2 }, (_, i) => causeIdOfOrg(orgAt(HUNGER_AF, i)));
    const src = entries();
    const full = createBallotPreparer({ reader: reader(chain, { pinned: async () => pins, ballotSize: async () => 2 }), entries: src });
    expect(await full.plan(T1, 10n)).toEqual(open);
    const noPool = createBallotPreparer({ reader: reader(chain, { poolOf: async () => ({ version: 0, poolSize: 0n }) }), entries: src });
    expect(await noPool.plan(T1, 10n)).toEqual(open);
    expect(src.calls).toBe(0);
    chain.prepared.add(`${T1}:10`.toLowerCase());
    expect(await createBallotPreparer({ reader: reader(chain), entries: entries() }).plan(T1, 10n)).toMatchObject({ type: "none", reason: "ballot prepared" });
  });

  it("is run by the keeper, which sends openEpoch once for a pin-filled ballot", async () => {
    const chain = new FakeChain().register(T1);
    const pins = Array.from({ length: 2 }, (_, i) => causeIdOfOrg(orgAt(HUNGER_AF, i)));
    const keeper = createKeeper({
      reader: chain.reader(),
      writer: chain.writer(),
      decryptor: chain.decryptor(),
      ballots: createBallotPreparer({ reader: reader(chain, { pinned: async () => pins, ballotSize: async () => 2 }), entries: entries() }),
      tokens: async () => [T1],
      epochGovernor: EG,
      takeoverGovernor: TG,
      zamaScheme: ZAMA,
      dryRun: false,
      maxTxPerRun: 10,
      lookbackEpochs: 0,
      log: collectLogs().log,
      backoff: new Backoff(),
    });
    await keeper.run();
    expect(chain.sent).toEqual([{ kind: "openEpoch", token: T1, epoch: 10n }]);
    expect(chain.epochOf(T1, 10n).opened).toBe(true);
    await keeper.run();
    expect(chain.sent).toHaveLength(1);
  });

  it("refuses an indexer catalogue with another root, or a pool the governor disagrees with", async () => {
    const chain = new FakeChain();
    await expect(createBallotPreparer({ reader: reader(chain), entries: entries(`0x${"cd".repeat(32)}`) }).plan(T1, 10n)).rejects.toBeInstanceOf(CatalogMismatch);
    await expect(
      createBallotPreparer({ reader: reader(chain, { poolOf: async () => ({ version: 1, poolSize: 41n }) }), entries: entries() }).plan(T1, 10n),
    ).rejects.toThrow(/pool size/);
  });

  it("is run by the keeper for the current epoch, once", async () => {
    const chain = new FakeChain().register(T1);
    const { log, logs } = collectLogs();
    const src = entries();
    const keeper = createKeeper({
      reader: chain.reader(),
      writer: chain.writer(),
      decryptor: chain.decryptor(),
      ballots: createBallotPreparer({ reader: reader(chain), entries: src }),
      tokens: async () => [T1],
      epochGovernor: EG,
      takeoverGovernor: TG,
      zamaScheme: ZAMA,
      dryRun: false,
      maxTxPerRun: 10,
      lookbackEpochs: 0,
      log,
      backoff: new Backoff(),
    });
    const s1 = await keeper.run();
    expect(s1.ballotsChecked).toBe(1);
    expect(chain.sent.filter((a) => a.kind === "prepareBallot")).toHaveLength(1);
    expect(src.calls).toBe(1);
    const s2 = await keeper.run();
    expect(s2.ballotsChecked).toBe(0);
    expect(chain.sent.filter((a) => a.kind === "prepareBallot")).toHaveLength(1);
    expect(logs.some((l) => l.msg === "keeper tx mined")).toBe(true);
  });
});

describe("curated ballots", () => {
  const HUNGER_AS = bucketId(2, 1);
  const cSizes = Array.from({ length: BUCKET_COUNT }, () => 0);
  cSizes[HUNGER_AF] = 40;
  cSizes[HUNGER_AS] = 10;
  const cFocus = { categoryMask: categoryMaskOf(["hunger"]), regionMask: regionMaskOf(["africa", "asia"]) };
  const WRONG = `0x${"ee".repeat(32)}` as Hex;
  const pick = (orgId: Hex, catalogIndex: number) => ({ orgId, catalogIndex, name: "org", score: 50, reasons: "relevant", sources: [] });
  // Africa: 5 picks, rank 2 claims the wrong org for its index. Asia: rank 0 points past the bucket.
  const af = [pick(orgAt(HUNGER_AF, 7), 7), pick(orgAt(HUNGER_AF, 3), 3), pick(WRONG, 9), pick(orgAt(HUNGER_AF, 11), 11), pick(orgAt(HUNGER_AF, 0), 0)];
  const as = [pick(orgAt(HUNGER_AS, 99), 99), pick(orgAt(HUNGER_AS, 2), 2), pick(orgAt(HUNGER_AS, 4), 4)];
  const built = buildReport(
    {
      schema: "varada.curation/v1",
      category: "hunger",
      epoch: 10,
      catalogVersion: 1,
      generatedAt: "2026-11-09T08:00:00.000Z",
      title: "t",
      intro: "",
      regions: [
        { region: "africa", weight: 7000, summary: "", events: [], picks: af, newsletter: "" },
        { region: "asia", weight: 3000, summary: "", events: [], picks: as, newsletter: "" },
      ],
    },
    null,
  );
  const [bAf, bAs] = built.regions as [BuiltRegion, BuiltRegion];
  const onChain = [
    { bucket: HUNGER_AF, picksRoot: bAf.picksRoot, count: 5, weight: 7000 },
    { bucket: HUNGER_AS, picksRoot: bAs.picksRoot, count: 3, weight: 3000 },
  ];
  const picksFor = (region: BuiltRegion, list: ReturnType<typeof pick>[]) => ({
    picksRoot: region.picksRoot,
    items: list.map((p, rank) => ({ rank, catalogIndex: p.catalogIndex, orgId: p.orgId, proof: pickProof(region, rank, p.catalogIndex, p.orgId) })),
  });
  function picks(over: Partial<Record<string, ReturnType<typeof picksFor> | null>> = {}): PickSource & { asked: string[] } {
    const all: Record<string, ReturnType<typeof picksFor> | null> = { africa: picksFor(bAf, af), asia: picksFor(bAs, as), ...over };
    const src = {
      asked: [] as string[],
      async picks(label: string, epoch: bigint, region: string) {
        src.asked.push(`${label}/${epoch}/${region}`);
        return all[region] ?? null;
      },
    };
    return src;
  }
  const cReader = (chain: FakeChain, over: Partial<BallotReader> = {}) =>
    reader(chain, {
      poolOf: async () => ({ version: 1, poolSize: 50n }),
      ballotSize: async () => 6,
      focusOf: async () => cFocus,
      bucketSizes: async () => cSizes,
      curationsFor: async () => onChain,
      ...over,
    });

  it("draws every curated slot with pick and catalogue proofs, then rotation, exactly as the governor plans", async () => {
    const chain = new FakeChain();
    const src = picks();
    const step = await createBallotPreparer({ reader: cReader(chain), entries: entries(), picks: src }).plan(T1, 10n);
    if (step.type !== "send" || step.action.kind !== "prepareCuratedBallot") throw new Error(`expected a curated prepare, got ${JSON.stringify(step)}`);
    expect(src.asked).toEqual(["hunger/10/africa", "hunger/10/asia"]);
    // Quotas for 6 slots at 7000/3000: Africa 5 (4 + the leftover), Asia 1.
    expect(curatedQuotas(6, onChain)).toEqual([5, 1]);
    const { curated, draws } = step.action;
    expect(curated.map((c) => c.pickOrgId)).toEqual([...af.map((p) => p.orgId), as[0]!.orgId]);
    for (const [i, c] of curated.entries()) {
      const region = i < 5 ? bAf : bAs;
      const rank = i < 5 ? i : 0;
      expect(c.pickProof).toEqual(pickProof(region, rank, c.catalogIndex, c.pickOrgId));
    }
    // The mismatched pick carries the real entry, so the governor can prove the mismatch.
    expect(curated[2]).toMatchObject({ catalogIndex: 9, pickOrgId: WRONG, entryOrgId: orgAt(HUNGER_AF, 9), entryProof: [ROOT] });
    // Past the bucket's end: no entry is needed.
    expect(curated[5]).toMatchObject({ catalogIndex: 99, entryOrgId: `0x${"0".repeat(64)}`, entryProof: [] });

    const expected = await planBallot(
      { token: T1, epoch: 10n, version: 1, bucketSizes: cSizes, ...cFocus, pinned: [], ballotSize: 6, curations: onChain },
      {
        entryAt: async (b, i) => orgAt(b, i),
        pickAt: async (b, rank) => (b === HUNGER_AF ? af[rank]! : as[rank]!),
        isBlocked: async () => false,
      },
    );
    expect(expected.options).toHaveLength(6);
    expect(draws.map((d) => d.orgId)).toEqual(expected.draws.map((d) => d.orgId));
    expect(draws.length).toBeGreaterThan(0);
  });

  it("falls back to plain rotation when no agent curated the focus this epoch", async () => {
    const chain = new FakeChain();
    const src = picks();
    const step = await createBallotPreparer({ reader: cReader(chain, { curationsFor: async () => [] }), entries: entries(), picks: src }).plan(T1, 10n);
    expect(step).toMatchObject({ type: "send", action: { kind: "prepareBallot" } });
    expect(src.asked).toHaveLength(0);
    // A zeroed curation (paused agent, other version) is the same as none.
    const zeroed = await createBallotPreparer({
      reader: cReader(chain, { curationsFor: async () => onChain.map((c) => ({ ...c, count: 0, weight: 0 })) }),
      entries: entries(),
      picks: src,
    }).plan(T1, 10n);
    expect(zeroed).toMatchObject({ type: "send", action: { kind: "prepareBallot" } });
  });

  it("refuses to prepare without the agent's published picks, or with picks for another root", async () => {
    const chain = new FakeChain();
    const plan = (src?: PickSource) => createBallotPreparer({ reader: cReader(chain), entries: entries(), picks: src }).plan(T1, 10n);
    await expect(plan(picks({ asia: null }))).rejects.toBeInstanceOf(CuratedPicksUnavailable);
    await expect(plan(picks({ africa: { ...picksFor(bAf, af), picksRoot: WRONG } }))).rejects.toThrow(/not published with root/);
    await expect(plan(picks({ africa: { ...picksFor(bAf, af), items: picksFor(bAf, af).items.slice(0, 3) } }))).rejects.toThrow(/rank 3/);
    await expect(plan(undefined)).rejects.toBeInstanceOf(CuratedPicksUnavailable);
  });

  it("never plans a skip: missing picks fail until they are served or the owner voids the curation", async () => {
    // The governor takes no ballot without published picks (requestCurationSkip always reverts).
    const chain = new FakeChain();
    const plan = (over: Partial<BallotReader> = {}) =>
      createBallotPreparer({ reader: cReader(chain, over), entries: entries(), picks: picks({ asia: null }) }).plan(T1, 10n);
    await expect(plan()).rejects.toMatchObject({ name: "CuratedPicksUnavailable", retryAt: undefined });
    await expect(plan()).rejects.toThrow(/voidCurations/);
    // Voided (`curationsFor` answers zeroes): rotation fills the ballot.
    const step = await plan({ curationsFor: async () => onChain.map((c) => ({ ...c, count: 0, weight: 0 })) });
    if (step.type !== "send" || step.action.kind !== "prepareBallot") throw new Error("expected a rotation prepare");
    const expected = await planRotation(
      { token: T1, epoch: 10n, version: 1, bucketSizes: cSizes, ...cFocus, pinned: [], ballotSize: 6 },
      { entryAt: async (b, i) => orgAt(b, i), isBlocked: async () => false },
    );
    expect(step.action.draws.map((d) => d.orgId)).toEqual(expected.draws.map((d) => d.orgId));
  });

  it("is retried by the keeper at least every 15 minutes, sends nothing meanwhile, and uses the picks once served", async () => {
    const chain = new FakeChain().register(T1);
    let wall = 1_000_000;
    let served = false;
    const all = picks();
    const src: PickSource = { picks: async (label, epoch, region) => (served || region === "africa" ? all.picks(label, epoch, region) : null) };
    const { log, logs } = collectLogs();
    const backoff = new Backoff({ now: () => wall });
    const keeper = createKeeper({
      reader: chain.reader(),
      writer: chain.writer(),
      decryptor: chain.decryptor(),
      ballots: createBallotPreparer({ reader: cReader(chain), entries: entries(), picks: src }),
      tokens: async () => [T1],
      epochGovernor: EG,
      takeoverGovernor: TG,
      zamaScheme: ZAMA,
      dryRun: false,
      maxTxPerRun: 10,
      lookbackEpochs: 0,
      log,
      backoff,
      now: () => wall,
    });
    // Six hours of failures: the wait doubles from 5 minutes but stops at 15.
    for (let i = 0; i < 24; i++) {
      await keeper.run();
      wall += 15 * 60_000;
    }
    expect(chain.sent).toEqual([]);
    const failed = logs.filter((l) => l.msg === "keeper step failed");
    expect(failed.length).toBeGreaterThanOrEqual(20);
    expect(failed.every((l) => l.data?.awaitingCuratedPicks === true && Number(l.data?.retryInSeconds) <= 900)).toBe(true);
    // The first report alarms and repeats log at warn, but a block that lasts pages again every
    // two hours: at 0h, 2h and 4h of the six.
    const errors = failed.filter((l) => l.level === "error");
    expect(errors).toHaveLength(3);
    expect(errors[0]!.data!.failuresSincePage).toBeUndefined();
    expect(Number(errors[1]!.data!.failuresSincePage)).toBeGreaterThan(1);
    expect(failed.indexOf(errors[1]!)).toBeGreaterThan(1);
    expect(String(failed[0]!.data!.error)).toMatch(/hunger\/asia picks for epoch 10.*voidCurations/);
    served = true;
    await keeper.run();
    expect(chain.sent.map((a) => a.kind)).toEqual(["prepareCuratedBallot"]);
  });

  it("is sent by the keeper as prepareCuratedBallot", async () => {
    const chain = new FakeChain().register(T1);
    const keeper = createKeeper({
      reader: chain.reader(),
      writer: chain.writer(),
      decryptor: chain.decryptor(),
      ballots: createBallotPreparer({ reader: cReader(chain), entries: entries(), picks: picks() }),
      tokens: async () => [T1],
      epochGovernor: EG,
      takeoverGovernor: TG,
      zamaScheme: ZAMA,
      dryRun: false,
      maxTxPerRun: 10,
      lookbackEpochs: 0,
      log: collectLogs().log,
      backoff: new Backoff(),
    });
    await keeper.run();
    expect(chain.sent.map((a) => a.kind)).toEqual(["prepareCuratedBallot"]);
  });
});

describe("backoff cap", () => {
  it("never waits longer than a failure's maxMs", () => {
    const b = new Backoff({ baseMs: 1_000, maxMs: 100_000, now: () => 0 });
    expect([1, 2, 3, 4].map(() => b.fail("k", undefined, 3_000))).toEqual([1_000, 2_000, 3_000, 3_000]);
  });

  it("never waits past a failure's retryAt", () => {
    let now = 0;
    const b = new Backoff({ baseMs: 1_000, maxMs: 100_000, now: () => now });
    for (let i = 0; i < 6; i++) b.fail("k");
    expect(b.fail("k", 5_000)).toBe(5_000);
    now = 4_999;
    expect(b.blocked("k")).toBe(true);
    now = 5_000;
    expect(b.blocked("k")).toBe(false);
    expect(b.fail("k", 1_000)).toBe(0);
  });

  it("defaults the cap to five run intervals, 10 minutes to 6 hours", () => {
    expect(defaultBackoffMaxMs(120_000)).toBe(600_000);
    expect(defaultBackoffMaxMs(30_000)).toBe(600_000);
    expect(defaultBackoffMaxMs(300_000)).toBe(1_500_000);
    expect(defaultBackoffMaxMs(3_600_000)).toBe(5 * 3_600_000);
    expect(defaultBackoffMaxMs(86_400_000)).toBe(6 * 3_600_000);
    expect(new Backoff().maxDelayMs).toBe(6 * 3_600_000);
  });

  it("keeps a Base keeper's retries well inside tallyGrace (120 s interval, 2 h grace)", () => {
    let now = 0;
    const b = new Backoff({ baseMs: 120_000, maxMs: defaultBackoffMaxMs(120_000), now: () => now });
    let retries = 0;
    // Six transient failures used to reach 6 h waits; now every wait is at most 10 minutes.
    while (now < 7_200_000) {
      now += b.fail("poll");
      retries++;
    }
    expect(retries).toBeGreaterThanOrEqual(12);
    expect(b.fail("poll")).toBe(600_000);
  });
});
