/**
 * Upkeep the fee path needs to keep moving, beside the governors: route pool price references and
 * live-mode donations.
 *
 * - **References.** `FeeConsolidator` converts fees only while a route pool's spot is within
 *   `maxDeviationTicks` of its moving reference. The reference follows spot only after a
 *   successful hop or a `syncReference`, so a market that moved while nothing converted leaves it
 *   behind, every conversion then fails its price guard, and fees stay held (on Ethereum this once
 *   stalled live donations). The keeper calls the permissionless `syncReference` for each route
 *   pool of the quote registry whose reference would move (an `eth_call` of `syncReference` itself
 *   says by how much): once the step reaches the per-call cap, else `maxAgeSeconds` after the last
 *   move, never twice within `minIntervalSeconds` (the move is time weighted: frequent calls only
 *   slow it), and daily while the anchor lags the reference (see {@link referenceDue}).
 * - **Held live fees.** A live swap whose conversion fails holds the fee in the live hook
 *   (`FeeTaken` with `converted = false`); `retryHeld` converts it once the guards pass again.
 * - **Live donations.** The vault pushes a cause's credit inside the swap that reaches the
 *   token's threshold, but a failed push (undeployed org, out of gas, …) only defers it. Buckets at
 *   or past their threshold are sent with `flush`, which also deploys the org.
 *
 * Buckets (`token`, `causeId`) are found from the live hook's `FeeTaken` logs, scanned
 * incrementally from the deploy block. Everything here is read from chain state each run; every
 * call is permissionless.
 */
import { feeConsolidatorAbi, liveDonationVaultAbi, quoteRegistryAbi, varadaLiveHookAbi } from "@varada/sdk/abis";
import { BaseError, ContractFunctionRevertedError, encodeAbiParameters, keccak256, type Address, type Hex, type PublicClient } from "viem";
import type { Log } from "../jobs/types.js";
import { redact, type PoolKeyArg } from "./chain.js";
import type { Step } from "./plan.js";

/** One upkeep item: a key for its backoff, what it is (for logs), and its next step. */
export interface UpkeepItem {
  key: string;
  ref: { pool: Hex } | { token: Address; cause: Hex; op: "retryHeld" | "flush" };
  next(): Promise<Step>;
}

export interface UpkeepPlanner {
  /** Items to drive this run (re-listed every run). */
  items(): Promise<UpkeepItem[]>;
}

/** `PoolKey` id (`PoolIdLibrary.toId`: keccak256 of the ABI-encoded key; v3 keys too). */
export function poolIdOf(k: PoolKeyArg): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  );
}

/** `FeeConsolidator.references(id)`. */
export interface ReferenceView {
  tick: number;
  updatedAt: bigint;
  set: boolean;
  anchor: number;
  anchoredAt: bigint;
}

export interface ReferencePolicy {
  /** Least time between two syncs of a pool (default 1 hour). */
  minIntervalSeconds: bigint;
  /** A reference that would move is synced at the latest this long after its last move (default 6 hours). */
  maxAgeSeconds: bigint;
  /** A lagging anchor is moved (through a sync) at most this often (default 1 day). */
  anchorIntervalSeconds: bigint;
}

export const DEFAULT_REFERENCE_POLICY: ReferencePolicy = { minIntervalSeconds: 3_600n, maxAgeSeconds: 6n * 3_600n, anchorIntervalSeconds: 86_400n };

/**
 * Whether to sync a pool's reference now, from its stored reference, the tick a `syncReference`
 * would leave (an `eth_call`), the per-call step cap (`maxDeviationTicks / 10`) and the chain time.
 *
 * A sync moves the reference by `(spot - tick) * elapsed / 1 day`, capped per call, so waiting
 * longer between syncs moves it further per call: a pool is synced as soon as the step reaches the
 * cap (the most one call can do), else once the last move is `maxAgeSeconds` old. A reference far
 * behind a moved market (fees held on `SlippageTooHigh` / `PriceDeviation`) then catches up in
 * capped steps every `cap * 1 day / gap` seconds instead of shrinking by 1/24 an hour.
 */
export function referenceDue(
  r: ReferenceView,
  syncedTick: number,
  now: bigint,
  p: ReferencePolicy = DEFAULT_REFERENCE_POLICY,
  stepCap = Number.POSITIVE_INFINITY,
): { due: boolean; reason: string } {
  if (!r.set) return { due: false, reason: "reference not seeded" };
  const age = now - r.updatedAt;
  const step = Math.abs(syncedTick - r.tick);
  if (age < p.minIntervalSeconds) return { due: false, reason: "synced recently" };
  if (step > 0 && step >= stepCap) return { due: true, reason: "reference behind spot (full step)" };
  if (step > 0 && age >= p.maxAgeSeconds) return { due: true, reason: "reference behind spot" };
  if (r.anchor !== r.tick && now - r.anchoredAt >= p.anchorIntervalSeconds) return { due: true, reason: "anchor behind reference" };
  return { due: false, reason: step === 0 ? "reference at spot" : "waiting for a larger step" };
}

/** Whether a live bucket's credit should be flushed (`creditLive`'s own push rule). */
export function flushDue(pending: bigint, threshold: bigint): boolean {
  if (pending === 0n) return false;
  return threshold === 0n || pending >= threshold;
}

export interface UpkeepDeps {
  client: Pick<PublicClient, "readContract" | "simulateContract" | "getBlock" | "getBlockNumber" | "getContractEvents">;
  log: Log;
  /** Reference sync: the consolidator and its quote registry (both or neither). */
  consolidator?: Address;
  quoteRegistry?: Address;
  referencePolicy?: ReferencePolicy;
  /** Live mode: hook (held fees, `FeeTaken` logs) and vault (credit, `flush`). */
  liveHook?: Address;
  liveVault?: Address;
  /** First block of the `FeeTaken` scan (the deploy block). */
  fromBlock?: bigint;
  /** Blocks per `eth_getLogs` request. */
  logChunk?: bigint;
  /** The route listing is re-read at most this often (ms; default 1 hour). */
  routesTtlMs?: number;
  /** Wall clock in ms (tests). */
  now?: () => number;
}

const revertName = (err: unknown): string | undefined => {
  if (!(err instanceof BaseError)) return undefined;
  const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
  return r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? r.signature ?? r.reason) : undefined;
};

/** Donation assets a route can end in (`DonationAsset.Usdc`, `DonationAsset.Eth`). */
const DONATION_ASSETS = [0, 1] as const;

export function createUpkeep(deps: UpkeepDeps): UpkeepPlanner {
  const c = deps.client;
  const policy = deps.referencePolicy ?? DEFAULT_REFERENCE_POLICY;
  const now = deps.now ?? Date.now;
  const chunk = deps.logChunk ?? 10_000n;
  const ttl = deps.routesTtlMs ?? 3_600_000;
  const read = <T>(address: Address, abi: unknown, functionName: string, args: readonly unknown[] = []) =>
    c.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  const warned = new Set<string>();
  const warnOnce = (key: string, msg: string, data: Record<string, unknown>) => {
    if (warned.has(key)) return;
    if (warned.size > 1_000) warned.clear();
    warned.add(key);
    deps.log("warn", msg, data);
  };

  let routes: { at: number; keys: Map<Hex, PoolKeyArg>; stepCap: number } | undefined;
  const routeKeys = async (): Promise<{ keys: Map<Hex, PoolKeyArg>; stepCap: number }> => {
    if (routes && now() - routes.at < ttl) return routes;
    const qr = deps.quoteRegistry!;
    const n = await read<bigint>(qr, quoteRegistryAbi, "quoteAssetCount");
    const assets = await Promise.all(Array.from({ length: Number(n) }, (_, i) => read<Address>(qr, quoteRegistryAbi, "quoteAssetAt", [BigInt(i)])));
    const lists = await Promise.all(assets.flatMap((a) => DONATION_ASSETS.map((da) => read<readonly PoolKeyArg[]>(qr, quoteRegistryAbi, "routeToOf", [a, da]))));
    const keys = new Map<Hex, PoolKeyArg>();
    for (const list of lists) for (const k of list) keys.set(poolIdOf(k), { currency0: k.currency0, currency1: k.currency1, fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: k.hooks });
    // `_moveReference` caps one move at maxDeviationTicks / 10 (at least one tick).
    const maxDev = await read<bigint>(deps.consolidator!, feeConsolidatorAbi, "maxDeviationTicks");
    routes = { at: now(), keys, stepCap: Math.max(1, Number(maxDev / 10n)) };
    return routes;
  };

  const chainNow = async () => (await c.getBlock({ blockTag: "latest" })).timestamp;

  const referenceItem = (consolidator: Address, poolId: Hex, key: PoolKeyArg, stepCap: number): UpkeepItem => ({
    key: `reference:${poolId}`,
    ref: { pool: poolId },
    async next() {
      const [tick, updatedAt, set, anchor, anchoredAt] = await read<readonly [number, number | bigint, boolean, number, number | bigint]>(consolidator, feeConsolidatorAbi, "references", [poolId]);
      const r: ReferenceView = { tick: Number(tick), updatedAt: BigInt(updatedAt), set, anchor: Number(anchor), anchoredAt: BigInt(anchoredAt) };
      if (!r.set) {
        warnOnce(`unseeded:${poolId}`, "keeper found a route pool without a price reference; its hops revert until the owner seeds it (seedReferences)", { pool: poolId });
        return { type: "none", reason: "reference not seeded", terminal: false };
      }
      let synced: number;
      try {
        const { result } = await c.simulateContract({ address: consolidator, abi: feeConsolidatorAbi, functionName: "syncReference", args: [key] } as never);
        synced = Number(result as number);
      } catch (err) {
        warnOnce(`sync:${poolId}:${revertName(err) ?? "error"}`, "keeper cannot sync a route pool reference", {
          pool: poolId,
          revert: revertName(err) ?? redact(err instanceof Error ? err.message : String(err)),
        });
        return { type: "none", reason: "syncReference would revert", terminal: false };
      }
      const d = referenceDue(r, synced, await chainNow(), policy, stepCap);
      if (!d.due) return { type: "none", reason: d.reason, terminal: false };
      return { type: "send", action: { kind: "syncReference", consolidator, poolId, key } };
    },
  });

  // ---- live buckets from FeeTaken logs
  const buckets = new Map<string, { token: Address; causeId: Hex }>();
  let nextBlock = deps.fromBlock ?? 0n;
  const scanBuckets = async () => {
    const hook = deps.liveHook!;
    const latest = await c.getBlockNumber();
    while (nextBlock <= latest) {
      const to = nextBlock + chunk - 1n < latest ? nextBlock + chunk - 1n : latest;
      const logs = (await c.getContractEvents({ address: hook, abi: varadaLiveHookAbi, eventName: "FeeTaken", fromBlock: nextBlock, toBlock: to, strict: true } as never)) as unknown as {
        args: { token: Address; causeId: Hex };
      }[];
      for (const l of logs) buckets.set(`${l.args.token.toLowerCase()}:${l.args.causeId.toLowerCase()}`, { token: l.args.token, causeId: l.args.causeId });
      nextBlock = to + 1n;
    }
  };

  const retryItem = (hook: Address, token: Address, causeId: Hex): UpkeepItem => ({
    key: `held:${token.toLowerCase()}:${causeId}`,
    ref: { token, cause: causeId, op: "retryHeld" },
    async next() {
      const held = await read<bigint>(hook, varadaLiveHookAbi, "heldRaw", [token, causeId]);
      if (held === 0n) return { type: "none", reason: "nothing held", terminal: false };
      return { type: "send", action: { kind: "retryHeld", hook, token, causeId, amount: held } };
    },
  });

  const flushItem = (vault: Address, token: Address, causeId: Hex): UpkeepItem => ({
    key: `flush:${token.toLowerCase()}:${causeId}`,
    ref: { token, cause: causeId, op: "flush" },
    async next() {
      const [[pending], threshold] = await Promise.all([
        read<readonly [bigint, number]>(vault, liveDonationVaultAbi, "pendingOf", [token, causeId]),
        read<bigint>(vault, liveDonationVaultAbi, "thresholdOf", [token]),
      ]);
      if (!flushDue(pending, threshold)) return { type: "none", reason: pending === 0n ? "nothing pending" : "below threshold", terminal: false };
      return { type: "send", action: { kind: "flushLive", vault, token, causeId } };
    },
  });

  return {
    async items() {
      const out: UpkeepItem[] = [];
      if (deps.consolidator && deps.quoteRegistry) {
        try {
          const { keys, stepCap } = await routeKeys();
          for (const [id, key] of keys) out.push(referenceItem(deps.consolidator, id, key, stepCap));
        } catch (err) {
          deps.log("warn", "keeper could not list route pools; references not synced this run", { error: redact(err instanceof Error ? err.message : String(err)) });
        }
      }
      if (deps.liveHook) {
        try {
          await scanBuckets();
        } catch (err) {
          deps.log("warn", "keeper could not scan live fee logs; using the buckets seen so far", { error: redact(err instanceof Error ? err.message : String(err)) });
        }
        for (const b of buckets.values()) {
          out.push(retryItem(deps.liveHook, b.token, b.causeId));
          if (deps.liveVault) out.push(flushItem(deps.liveVault, b.token, b.causeId));
        }
      }
      return out;
    },
  };
}
