import { entryProof, loadCatalog, type BuiltCatalog, type CatalogOrg } from "@varada/cause-catalog";
import {
  CATEGORIES,
  REGIONS,
  bucketParts,
  focusBuckets,
  type CatalogEntry,
} from "@varada/sdk";
import type { Hex } from "viem";

/** The public shape of a catalogue org: no descriptions, no image URLs. */
export interface CatalogOrgResult {
  orgId: Hex;
  causeId: Hex;
  ein: string | null;
  name: string;
  country: string | null;
  state: string | null;
  nteeCode: string | null;
  claimed: boolean;
  categories: string[];
  regions: string[];
  /** ENS label (`<label>.org.<parent>`), when the catalogue build assigned one. */
  label?: string;
  /**
   * The org id Endaoment's factory uses on Ethereum, when the build resolved it. Usually `orgId`;
   * different when the live entity was created under another id. Absent on older builds.
   */
  ethOrgId?: Hex;
  /**
   * The org id Endaoment's factory uses on the indexed chain (`CHAIN_ID`), when the build resolved
   * it: on Base some large orgs live under another id than on Ethereum. Absent on older builds.
   */
  chainOrgId?: Hex;
}

export interface CatalogEntryWithProof extends CatalogEntry {
  proof: Hex[];
}

export interface CatalogSearch {
  q?: string;
  categoryMask?: bigint;
  regionMask?: number;
  offset: number;
  limit: number;
}

/** Read access to the published cause catalogue, loaded once into memory. */
export interface CatalogStore {
  /** Null until loaded (or when no source is configured, or loading failed). */
  catalog(): BuiltCatalog | null;
  search(q: CatalogSearch): { items: CatalogOrgResult[]; total: number } | null;
  /** Orgs by cause id (`keccak256(orgId)`); unknown ids are omitted. */
  causes(causeIds: Hex[]): CatalogOrgResult[] | null;
  /** By org id or cause id (hex), EIN (hyphen optional) or Endaoment id. */
  org(id: string): { org: CatalogOrgResult; entries: CatalogEntryWithProof[] } | null | undefined;
  /** Entries by `(bucket, index)`, with proofs; unknown entries are omitted. */
  entries(at: { bucket: number; index: number }[]): CatalogEntryWithProof[] | null;
  /**
   * Entries of the loaded snapshot whose root is `root`: the main one or an extra (older) one.
   * Null while nothing is loaded; undefined when no loaded snapshot has that root.
   */
  entriesOf(root: Hex, at: { bucket: number; index: number }[]): CatalogEntryWithProof[] | null | undefined;
  pool(categoryMask: bigint, regionMask: number): { poolSize: number; buckets: { bucket: number; category: string; region: string; size: number }[] } | null;
}

/** Fields newer catalogue builds add (names and per-chain org ids); read loosely so older builds load. */
interface NamedOrg {
  label?: unknown;
  chains?: { chainId?: unknown; orgId?: unknown; source?: unknown }[];
}
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
function chainOrgIdOf(n: NamedOrg, chainId: number): Hex | undefined {
  const ch = Array.isArray(n.chains) ? n.chains.find((x) => x?.chainId === chainId && x.source !== "unresolved") : undefined;
  return typeof ch?.orgId === "string" && HEX32_RE.test(ch.orgId) && !/^0x0+$/.test(ch.orgId) ? (ch.orgId as Hex) : undefined;
}

function nameFields(o: CatalogOrg, chainId = 1): Pick<CatalogOrgResult, "label" | "ethOrgId" | "chainOrgId"> {
  const n = o as unknown as NamedOrg;
  const ethOrgId = chainOrgIdOf(n, 1);
  const chainOrgId = chainId === 1 ? ethOrgId : chainOrgIdOf(n, chainId);
  return {
    ...(typeof n.label === "string" && LABEL_RE.test(n.label) ? { label: n.label } : {}),
    ...(ethOrgId ? { ethOrgId } : {}),
    ...(chainOrgId ? { chainOrgId } : {}),
  };
}

const toResultOn = (chainId: number) => (o: CatalogOrg): CatalogOrgResult => ({
  ...nameFields(o, chainId),
  orgId: o.orgId,
  causeId: o.causeId,
  ein: o.ein,
  name: o.name,
  country: o.country,
  state: o.state,
  nteeCode: o.nteeCode,
  claimed: o.claimed,
  categories: o.categories,
  regions: o.regions,
});

/** The `<label>.org.<parent>` names a catalogue build registers (`/api/catalog` `names`). */
export interface NamesSummary {
  /** Names in the names tree: every org with a label and its three chain records. */
  count: number;
  /** `VaradaOrgResolver.root()` for this build. */
  root: Hex;
  shardBits: number;
}

const namesSummaries = new WeakMap<BuiltCatalog, NamesSummary | null>();

/**
 * The names a build registers, or null for a build without names. Counted the way `namesFromOrgs`
 * builds the tree, from `orgs.jsonl`, so it does not need `labels.json`. Cached per catalogue.
 */
export function namesSummary(c: BuiltCatalog): NamesSummary | null {
  const hit = namesSummaries.get(c);
  if (hit !== undefined) return hit;
  let out: NamesSummary | null = null;
  if (c.meta.namesRoot && c.meta.namesShardBits) {
    const count = c.names
      ? c.names.shards.shards.reduce((n, s) => n + s.length, 0)
      : c.orgs.filter((o) => o.label && o.chains?.length === 3).length;
    out = { count, root: c.meta.namesRoot, shardBits: c.meta.namesShardBits };
  }
  namesSummaries.set(c, out);
  return out;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const slugOfCategory = (bit: number) => CATEGORIES.find((c) => c.bit === bit)?.slug ?? `category-${bit}`;
const slugOfRegion = (bit: number) => REGIONS.find((r) => r.bit === bit)?.slug ?? `region-${bit}`;

/** Builds the in-memory indexes over a loaded catalogue. Exported for tests. */
export function catalogStoreOf(c: BuiltCatalog | null, chainId = 1): CatalogStore {
  if (!c) {
    return { catalog: () => null, search: () => null, causes: () => null, org: () => null, entries: () => null, entriesOf: () => null, pool: () => null };
  }
  const toResult = toResultOn(chainId);
  // Searchable text: the name, the ENS label and the EIN (digits only, so "52-0907625" matches too).
  const names = c.orgs.map((o) => {
    const label = nameFields(o).label;
    return `${o.name.toLowerCase()}${label ? `\n${label}` : ""}${o.ein ? `\n${o.ein.replace(/-/g, "")}` : ""}`;
  });
  const masks = c.orgs.map((o) => ({ c: BigInt(o.categoryMask), r: o.regionMask }));
  // Results come in rank order (highest first, then name); exact matches of the whole query (the
  // label, the name or the EIN) come before everything else.
  const order = c.orgs
    .map((o, i) => i)
    .sort((a, b) => (c.orgs[b]!.rank ?? 0) - (c.orgs[a]!.rank ?? 0) || cmp(names[a]!, names[b]!) || a - b);
  const position = new Array<number>(order.length);
  order.forEach((i, p) => (position[i] = p));
  const exact = new Map<string, number[]>();
  const addExact = (k: string, i: number) => {
    const l = exact.get(k);
    if (!l) exact.set(k, [i]);
    else if (!l.includes(i)) l.push(i);
  };
  c.orgs.forEach((o, i) => {
    addExact(o.name.trim().toLowerCase(), i);
    const label = nameFields(o).label;
    if (label) addExact(label, i);
    if (o.ein) addExact(o.ein.replace(/-/g, ""), i);
  });
  const byKey = new Map<string, number>();
  c.orgs.forEach((o, i) => {
    byKey.set(o.orgId.toLowerCase(), i);
    byKey.set(o.causeId.toLowerCase(), i);
    byKey.set(o.id.toLowerCase(), i);
    if (o.ein) byKey.set(o.ein.replace(/-/g, ""), i);
  });
  const orgAt = new Map<string, Hex>();
  for (const [, [bucket, index, orgId]] of c.tree.entries()) orgAt.set(`${bucket}:${index}`, orgId);
  const withProof = (e: CatalogEntry): CatalogEntryWithProof => ({ ...e, proof: entryProof(c.tree, e) });
  const entries = (at: { bucket: number; index: number }[]) => {
    const out: CatalogEntryWithProof[] = [];
    for (const { bucket, index } of at) {
      const orgId = orgAt.get(`${bucket}:${index}`);
      if (orgId) out.push(withProof({ bucket, index, orgId }));
    }
    return out;
  };

  return {
    catalog: () => c,
    search(q) {
      const raw = q.q?.trim().toLowerCase();
      // An EIN typed with its hyphen, or a full ENS name, searches as the stored form.
      const needle = raw && /^\d{2}-\d{7}$/.test(raw) ? raw.replace("-", "") : raw?.replace(/\.org\.[a-z0-9.-]+$/, "");
      const out: CatalogOrgResult[] = [];
      let total = 0;
      const passes = (i: number) =>
        (q.categoryMask === undefined || (masks[i]!.c & q.categoryMask) !== 0n) && (q.regionMask === undefined || (masks[i]!.r & q.regionMask) !== 0);
      const take = (i: number) => {
        if (total >= q.offset && out.length < q.limit) out.push(toResult(c.orgs[i]!));
        total++;
      };
      const first = new Set(needle ? (exact.get(needle) ?? []).filter(passes).sort((a, b) => position[a]! - position[b]!) : []);
      for (const i of first) take(i);
      for (const i of order) {
        if (first.has(i) || !passes(i)) continue;
        if (needle && !names[i]!.includes(needle)) continue;
        take(i);
      }
      return { items: out, total };
    },
    causes(causeIds) {
      const out: CatalogOrgResult[] = [];
      for (const id of causeIds) {
        const i = byKey.get(id.toLowerCase());
        if (i !== undefined && c.orgs[i]!.causeId.toLowerCase() === id.toLowerCase()) out.push(toResult(c.orgs[i]!));
      }
      return out;
    },
    org(id) {
      const key = id.trim().toLowerCase().replace(/^(\d{2})-(\d{7})$/, "$1$2");
      const i = byKey.get(key);
      if (i === undefined) return undefined;
      const o = c.orgs[i]!;
      return { org: toResult(o), entries: o.entries.map((e) => withProof({ ...e, orgId: o.orgId })) };
    },
    entries,
    entriesOf: (root, at) => (root.toLowerCase() === c.meta.root.toLowerCase() ? entries(at) : undefined),
    pool(categoryMask, regionMask) {
      const buckets = focusBuckets(c.meta.bucketSizes, categoryMask, regionMask).map(({ bucket, size }) => {
        const { categoryBit, regionBit } = bucketParts(bucket);
        return { bucket, category: slugOfCategory(categoryBit), region: slugOfRegion(regionBit), size };
      });
      return { poolSize: buckets.reduce((n, b) => n + b.size, 0), buckets };
    },
  };
}

/** Backoff between failed catalogue loads: `initialMs`, doubling per failure, capped at `maxMs`. */
export const CATALOG_RETRY = { initialMs: 15_000, maxMs: 600_000 } as const;

/** The delay before the retry that follows the `failures`-th consecutive failed load (1-based). No jitter. */
export function catalogRetryDelay(failures: number, retry: { initialMs: number; maxMs: number } = CATALOG_RETRY): number {
  const n = Math.max(1, Math.floor(failures));
  // 2 ** n overflows to Infinity long after the cap, so the min() keeps it finite.
  return Math.min(retry.maxMs, retry.initialMs * 2 ** (n - 1));
}

/**
 * The longest one load may take before it is aborted and counted as failed. `orgs.jsonl` of a full
 * catalogue is ~360 MB, so this is generous; it exists so a gateway that accepts the request and
 * then stalls (an unsynced Swarm chunk) cannot leave the routes at 503 with no retry scheduled.
 */
export const CATALOG_ATTEMPT_TIMEOUT_MS = 900_000;

/** A load that returned a catalogue whose `meta.root` is not a 32-byte hex: treated as failed. */
export class CatalogRootError extends Error {
  override name = "CatalogRootError";
}

/** A load that did not finish within the attempt timeout: aborted and treated as failed. */
export class CatalogTimeoutError extends Error {
  override name = "CatalogTimeoutError";
}

/**
 * Loads the catalogue from `source` in the background and swaps it in when ready. Without a
 * source every call answers null (the routes return 503). Load errors are logged by name only.
 *
 * A failed load (an error, or a catalogue whose `meta.root` is not a 0x-prefixed 32-byte hex) is
 * retried for each source on its own, indefinitely, after `catalogRetryDelay` (15 s doubling to
 * 10 min); the routes keep answering 503 until the main source loads. A source that loaded is not
 * loaded again. An attempt still running after `CATALOG_ATTEMPT_TIMEOUT_MS` is aborted (its
 * fetches get an abort signal) and counts as failed. Retry and timeout timers are unref'd, so they
 * never keep the process alive; `stop()` cancels them and aborts a load still in flight.
 *
 * `ready` resolves once every source's first attempt has settled, loaded or failed, so startup is
 * never blocked on a slow or unavailable gateway; a later retry does not change it.
 *
 * `source` may list several snapshots, comma-separated: the first is the catalogue every route
 * serves; the others are only served by `entriesOf` (`/api/catalog/entries?root=`), for ballots
 * still built from an older version. Rotation rounds keep the version in effect at the start of
 * the weekly epoch containing their vote start until the next epoch, so after a version is
 * published mid-week the previous snapshot is listed second until that epoch ends. Each snapshot
 * is held in memory.
 */
export function createCatalogStore(
  source: string | undefined,
  opts: {
    fetch?: typeof fetch;
    log?: (msg: string) => void;
    /** Overrides `CATALOG_RETRY` (tests). */
    retry?: { initialMs: number; maxMs: number };
    /** Overrides `CATALOG_ATTEMPT_TIMEOUT_MS` (tests). */
    attemptTimeoutMs?: number;
    /** Replaces `loadCatalog` (tests). */
    load?: (source: string, fetchFn?: typeof fetch) => Promise<BuiltCatalog>;
    /** Indexed chain, for each org's `chainOrgId` (default 1). */
    chainId?: number;
  } = {},
): CatalogStore & { ready: Promise<void>; stop(): void } {
  const sources = (source ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const retry = opts.retry ?? CATALOG_RETRY;
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? CATALOG_ATTEMPT_TIMEOUT_MS;
  const load = opts.load ?? loadCatalog;
  const baseFetch: typeof fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const stores: CatalogStore[] = sources.map(() => catalogStoreOf(null));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const inflight = new Set<AbortController>();
  let stopped = false;
  const unref = (t: ReturnType<typeof setTimeout>) => (t as { unref?: () => void }).unref?.();

  /** One attempt for source `i`; on failure schedules the next. Never rejects. */
  const attempt = async (i: number, failures: number): Promise<void> => {
    const what = i === 0 ? "catalogue" : "catalogue (extra)";
    const ctl = new AbortController();
    inflight.add(ctl);
    // Settles the attempt on timeout or stop() even if the load ignores the signal.
    const aborted = new Promise<never>((_, reject) => {
      ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true });
    });
    const deadline = setTimeout(() => ctl.abort(new CatalogTimeoutError("catalogue load timed out")), attemptTimeoutMs);
    unref(deadline);
    const fetchFn: typeof fetch = (input, init) => baseFetch(input, { ...init, signal: ctl.signal });
    try {
      const c = await Promise.race([load(sources[i]!, fetchFn), aborted]);
      if (typeof c?.meta?.root !== "string" || !HEX32_RE.test(c.meta.root)) throw new CatalogRootError("catalogue root is not a 32-byte hex");
      if (stopped) return;
      stores[i] = catalogStoreOf(c, opts.chainId);
      opts.log?.(`${what} loaded: ${c.orgs.length} orgs, root ${c.meta.root}`);
    } catch (e: unknown) {
      if (stopped) return;
      const n = failures + 1;
      const delay = catalogRetryDelay(n, retry);
      opts.log?.(`${what} load failed: ${e instanceof Error ? e.name : "unknown"}; retry ${n} in ${Math.round(delay / 1000)}s`);
      const t = setTimeout(() => {
        timers.delete(t);
        void attempt(i, n);
      }, delay);
      unref(t);
      timers.add(t);
    } finally {
      clearTimeout(deadline);
      inflight.delete(ctl);
    }
  };
  const ready = Promise.all(sources.map((_, i) => attempt(i, 0))).then(() => undefined);
  const main = () => stores[0] ?? catalogStoreOf(null);
  return {
    ready,
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const ctl of inflight) ctl.abort(new Error("catalogue store stopped"));
      inflight.clear();
    },
    catalog: () => main().catalog(),
    search: (q) => main().search(q),
    causes: (ids) => main().causes(ids),
    org: (id) => main().org(id),
    entries: (at) => main().entries(at),
    entriesOf(root, at) {
      for (const st of stores) {
        const r = st.entriesOf(root, at);
        if (r) return r;
      }
      // Still loading: the routes answer 503 rather than "unknown root".
      return main().catalog() ? undefined : null;
    },
    pool: (cm, rm) => main().pool(cm, rm),
  };
}
