/** Client for the indexer HTTP API: JSON, cursor pagination, bigint values as decimal strings. */
import { donationAssetOrDefault, isBallotSize, type DonationAsset } from "@varada/sdk";

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface TokenSummary {
  address: string;
  name: string;
  symbol: string;
  creator?: string;
  feeBps?: number;
  /** Asset every fee, credit and donation amount of the token is in; absent means USDC. */
  donationAsset?: DonationAsset;
  metadataURI?: string;
  /** ENS label (`<label>.<parent>`), when the indexer has the profile. */
  label?: string;
  controller?: string;
  editor?: string;
  logoRef?: string;
  suppressed?: boolean;
}

/** `TokenProfileRegistry` profile of a token, from the indexer or the chain. */
export interface TokenProfile {
  label: string | null;
  labelhash?: string;
  controller: string | null;
  editor: string | null;
  /** bytes32 Swarm reference, or null when unset. */
  logoRef: string | null;
  suppressed: boolean;
  registeredAt?: number;
  textRecords: Record<string, string>;
}

/** A token's cause focus, fixed at launch: the catalogue categories and regions its ballots draw from. */
export interface TokenFocus {
  /** uint64 category bit mask as a decimal string. */
  categoryMask: string;
  regionMask: number;
  categories: string[];
  regions: string[];
}

/**
 * A token's ballot size: the platform's cap, the token's own choice (0 follows the cap) and
 * `size`, what its next unprepared ballot gets (2..32).
 */
export interface TokenBallotSize {
  cap: number;
  choice: number;
  size: number;
  /** Epoch from which `choice` applies; null when the token never chose. */
  choiceEffectiveFrom: string | null;
}

/** Fees collected for a token, in USDC base units (6 decimals) as decimal strings. */
export interface TokenFeeTotals {
  platformAmount: string;
  causeAmount: string;
  /** Number of deposits into the fee vault. */
  collections: number;
  lastCollectedAt: number | null;
}

export interface TokenDetail extends TokenSummary {
  /** Absent or null from the chain fallback and for tokens that never collected fees. */
  feeTotals?: TokenFeeTotals | null;
  profile: TokenProfile | null;
  /** Causes the controller pinned (they lead every ballot); null when none. */
  shortlist: string[] | null;
  /** Null when not known yet. */
  focus: TokenFocus | null;
  /** Null when not reported (older indexer, chain read failed): assume up to 32 options. */
  ballotSize: TokenBallotSize | null;
}

/** A catalogue org (`/api/catalog/*`). */
export interface CatalogOrg {
  orgId: string;
  causeId: string;
  ein: string | null;
  name: string;
  country: string | null;
  state: string | null;
  nteeCode: string | null;
  categories: string[];
  regions: string[];
  /** ENS label: the org's name is `<label>.org.<parent>`. Null on catalogue builds without names. */
  label: string | null;
  /** The org id Endaoment's factory uses on Ethereum when it differs from `orgId`; else null. */
  ethOrgId: string | null;
}

export interface CatalogEntry {
  bucket: number;
  index: number;
  orgId: string;
  proof: string[];
}

export interface CatalogSummary {
  root: string;
  orgs: number;
  entries: number;
  categories: { slug: string; label: string; bit: number; orgs: number }[];
  regions: { slug: string; label: string; bit: number; orgs: number }[];
}

export interface PollSummary {
  opened: boolean;
  closed: boolean;
  isFinal: boolean;
  optionCount: number;
  /** Decrypted per-option totals (whole tokens), once final. */
  counts: string[] | null;
  ballotCount: number;
  scheme?: string;
}

export interface EpochDetail {
  epoch: string;
  options: string[];
  poll: PollSummary | null;
  voterCount?: number;
  start?: number;
  /** Exclusive end of the epoch: the next epoch's start, whatever the schedule was. */
  end?: number;
  /**
   * First second a ballot is accepted (`EpochGovernor.votingOpensAt`): the epoch is in its trading
   * phase before it and ballots revert `VotingNotOpen`. Equals `start` when voting is open all epoch;
   * undefined from an indexer that predates the schedule fields (then voting is open from `start`).
   */
  votingOpensAt?: number;
  /** Seconds: the length, voting window and hold window of this epoch's schedule segment. */
  length?: number;
  votingWindow?: number;
  holdWindow?: number;
  snapshot?: number;
  winningCause?: string | null;
  finalized?: boolean;
  /** The ballot is fixed (pins plus rotation draws); voting needs it. */
  prepared?: boolean;
  /** Focus pool size the ballot was drawn from. */
  poolSize?: string;
  /** Pins at the head of the prepared ballot; null until prepared, undefined from an older indexer or the chain fallback. */
  pinnedCount?: number | null;
  /** Ballot size the epoch was prepared with (2..32); null until prepared, undefined from an older indexer or the chain fallback. */
  ballotSize?: number | null;
  /** Curated picks placed right after the pins; null until prepared, undefined from an older indexer or the chain fallback. */
  curatedCount?: number | null;
  /**
   * Where each option came from, aligned with `options` by index; an entry is null when unknown
   * (ballot not prepared, or an indexer that does not report the counts). Always set by
   * `toEpochDetail`; absent on the chain fallback.
   */
  optionSources?: (OptionSource | null)[];
  /** Chain fallback only: the ballot is prepared but its `BallotPrepared` log could not be read, so `options` is empty. */
  ballotUnavailable?: boolean;
  [key: string]: unknown;
}

/** How an option reached the ballot: the token's pins first, then curator agents' picks, then rotation draws. */
export const OPTION_SOURCES = ["pinned", "curated", "rotation"] as const;
export type OptionSource = (typeof OPTION_SOURCES)[number];

export interface TakeoverItem {
  proposalId: string;
  token: string;
  proposer: string;
  newController: string;
  start?: number;
  end?: number;
  executionDeadline?: number;
  snapshot?: number;
  /** `snapshot - lookback`: weights are the smaller of the votes at both points. */
  lookbackSnapshot?: number;
  quorumWeight: string;
  /** Circulating supply at the snapshot (whole tokens); quorum is a share of it. */
  circulatingWeight?: string;
  forWeight: string;
  againstWeight: string;
  closed: boolean;
  tallied: boolean;
  executed: boolean;
  canceled: boolean;
  ballotCount: number;
  state: string;
}

export interface QuoteAssetRow {
  asset: string;
  kind?: number;
  active: boolean;
  decimals?: number;
}

export const ACTIVITY_KINDS = ["launch", "fees", "consolidated", "donation", "vote", "epoch", "trade", "live_donation"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface ActivityItem {
  id: string;
  kind: string;
  token?: string;
  timestamp?: number;
  txHash?: string;
  /** Kind-specific payload; bigint values arrive as decimal strings. */
  data: Record<string, unknown>;
}

export interface CauseSummary {
  name: string;
  causeId: string;
  orgId: string | null;
  address: string | null;
  isDeployed: boolean;
}

export interface EpochSummary {
  epoch: string;
  [key: string]: unknown;
}

export interface Stats {
  [key: string]: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function toSeconds(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(BigInt(v));
  return undefined;
}

const bool = (v: unknown) => v === true;

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

/** Decimal string for bigint-ish values (the indexer sends bigints as strings). */
function dec(v: unknown): string {
  if (typeof v === "string" && /^\d+$/.test(v)) return v;
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v);
  if (typeof v === "bigint") return v.toString();
  return "0";
}

function strList(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
}

export type Hex32 = `0x${string}`;

/** A catalogue entry and its proof against the version's root (`/api/catalog/entries`). */
export interface EntryProof {
  bucket: number;
  index: number;
  orgId: Hex32;
  proof: Hex32[];
}

/** A curator pick leaf and its proof against the agent's picks root. */
export interface PickProof {
  rank: number;
  catalogIndex: number;
  orgId: Hex32;
  proof: Hex32[];
}

function hex32(v: unknown): Hex32 | null {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v.toLowerCase() as Hex32) : null;
}

function proofOf(v: unknown): Hex32[] {
  const out = Array.isArray(v) && v.length <= 64 ? v.map(hex32) : null;
  if (!out || out.some((p) => p === null)) throw new IndexerError("Malformed proof");
  return out as Hex32[];
}

const uint = (v: unknown, max: number): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) throw new IndexerError("Malformed integer");
  return v;
};

function toEntryProof(v: unknown): EntryProof {
  const orgId = isRecord(v) ? hex32(v.orgId) : null;
  if (!isRecord(v) || !orgId) throw new IndexerError("Malformed catalogue entry");
  return { bucket: uint(v.bucket, 1023), index: uint(v.index, 2 ** 32 - 1), orgId, proof: proofOf(v.proof) };
}

function toPickProof(v: unknown): PickProof {
  const orgId = isRecord(v) ? hex32(v.orgId) : null;
  if (!isRecord(v) || !orgId) throw new IndexerError("Malformed agent pick");
  return { rank: uint(v.rank, 255), catalogIndex: uint(v.catalogIndex, 2 ** 32 - 1), orgId, proof: proofOf(v.proof) };
}

const ZERO_BYTES32 = /^0x0{64}$/i;
const ZERO_ADDRESS = /^0x0{40}$/i;

/** Null for missing, empty or all-zero values. */
function nonZero(v: unknown, zero: RegExp): string | null {
  const s = str(v);
  return s && s !== "0x" && !zero.test(s) ? s : null;
}

export function toToken(v: unknown): TokenSummary | null {
  if (!isRecord(v) || typeof v.address !== "string") return null;
  return {
    address: v.address,
    name: str(v.name) ?? "",
    symbol: str(v.symbol) ?? "",
    creator: str(v.creator),
    feeBps: typeof v.feeBps === "number" ? v.feeBps : undefined,
    donationAsset: v.donationAsset === undefined ? undefined : donationAssetOrDefault(v.donationAsset),
    metadataURI: str(v.metadataUri) ?? str(v.metadataURI),
    label: str(v.label),
    controller: nonZero(v.controller, ZERO_ADDRESS) ?? undefined,
    editor: nonZero(v.editor, ZERO_ADDRESS) ?? undefined,
    logoRef: nonZero(v.logoRef, ZERO_BYTES32) ?? undefined,
    suppressed: typeof v.suppressed === "boolean" ? v.suppressed : undefined,
  };
}

export function toProfile(v: unknown): TokenProfile | null {
  if (!isRecord(v)) return null;
  const texts: Record<string, string> = {};
  if (isRecord(v.textRecords)) {
    for (const [k, val] of Object.entries(v.textRecords)) if (typeof val === "string" && val !== "") texts[k] = val;
  }
  return {
    label: str(v.label) ?? null,
    labelhash: str(v.labelhash),
    controller: nonZero(v.controller, ZERO_ADDRESS),
    editor: nonZero(v.editor, ZERO_ADDRESS),
    logoRef: nonZero(v.logoRef, ZERO_BYTES32),
    suppressed: bool(v.suppressed),
    registeredAt: num(v.registeredAt),
    textRecords: texts,
  };
}

/** Token detail; the profile falls back to the list-level fields when `profile` is absent. */
export function toTokenDetail(v: unknown): TokenDetail | null {
  const t = toToken(v);
  if (!t || !isRecord(v)) return null;
  let profile = toProfile(v.profile);
  if (!profile && t.label) {
    profile = {
      label: t.label,
      controller: t.controller ?? null,
      editor: t.editor ?? null,
      logoRef: t.logoRef ?? null,
      suppressed: t.suppressed ?? false,
      textRecords: {},
    };
  }
  return { ...t, feeTotals: toFeeTotals(v.feeTotals), profile, shortlist: strList(v.shortlist), focus: toFocus(v.focus), ballotSize: toBallotSize(v.ballotSize) };
}

function toFeeTotals(v: unknown): TokenFeeTotals | null {
  if (!isRecord(v)) return null;
  return {
    platformAmount: dec(v.platformAmount),
    causeAmount: dec(v.causeAmount),
    collections: num(v.collections) ?? 0,
    lastCollectedAt: toSeconds(v.lastCollectedAt) ?? null,
  };
}

function toBallotSize(v: unknown): TokenBallotSize | null {
  if (!isRecord(v)) return null;
  const cap = num(v.cap);
  const choice = num(v.choice);
  const size = num(v.size);
  if (cap === undefined || choice === undefined || size === undefined || !isBallotSize(cap) || !isBallotSize(size)) return null;
  if (choice !== 0 && !isBallotSize(choice)) return null;
  const from = v.choiceEffectiveFrom;
  return { cap, choice, size, choiceEffectiveFrom: from === null || from === undefined ? null : dec(from) };
}

function toFocus(v: unknown): TokenFocus | null {
  if (!isRecord(v)) return null;
  const regionMask = num(v.regionMask);
  if (v.categoryMask === undefined || regionMask === undefined) return null;
  return { categoryMask: dec(v.categoryMask), regionMask, categories: strList(v.categories) ?? [], regions: strList(v.regions) ?? [] };
}

function toCatalogOrg(v: unknown): CatalogOrg | null {
  if (!isRecord(v) || typeof v.causeId !== "string" || typeof v.orgId !== "string") return null;
  return {
    orgId: v.orgId,
    causeId: v.causeId.toLowerCase(),
    ein: str(v.ein) ?? null,
    name: str(v.name) ?? v.causeId,
    country: str(v.country) ?? null,
    state: str(v.state) ?? null,
    nteeCode: str(v.nteeCode) ?? null,
    categories: strList(v.categories) ?? [],
    regions: strList(v.regions) ?? [],
    label: typeof v.label === "string" && /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(v.label) ? v.label : null,
    ethOrgId: typeof v.ethOrgId === "string" && /^0x[0-9a-fA-F]{64}$/.test(v.ethOrgId) ? v.ethOrgId.toLowerCase() : null,
  };
}

function toCatalogEntry(v: unknown): CatalogEntry | null {
  if (!isRecord(v) || typeof v.orgId !== "string") return null;
  const bucket = num(v.bucket);
  const index = num(v.index);
  if (bucket === undefined || index === undefined) return null;
  return { bucket, index, orgId: v.orgId, proof: strList(v.proof) ?? [] };
}

/** At most this many cause ids per `/api/catalog/causes` request (the route's own cap). */
const CATALOG_CAUSES_MAX_IDS = 50;
/**
 * Encoded length budget of one request's `ids` value. The indexer refuses URLs over 2048
 * characters (`MAX_URL_LENGTH`, 414) counting its own origin and path, and each 32-byte id costs 69
 * encoded characters (66 plus `%2C`), so a full 32-option ballot in one request (about 2.2k) was
 * refused and every option fell back to its hex id. 1400 leaves room for the origin and path.
 */
const CATALOG_CAUSES_QUERY_BUDGET = 1400;

/** Cause ids split into requests that stay under the indexer's URL length limit and id cap. */
export function catalogCauseChunks(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const id of ids) {
    const cost = encodeURIComponent(id).length + (cur.length ? 3 : 0);
    if (cur.length && (cur.length >= CATALOG_CAUSES_MAX_IDS || len + cost > CATALOG_CAUSES_QUERY_BUDGET)) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    len += encodeURIComponent(id).length + (cur.length ? 3 : 0);
    cur.push(id);
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

const items = <T>(v: unknown, f: (x: unknown) => T | null): T[] =>
  isRecord(v) && Array.isArray(v.items) ? v.items.map(f).filter((x): x is T => x !== null) : [];

const countOrNull = (v: unknown): number | null | undefined => (v === null ? null : num(v));

/**
 * Per-option sources: the indexer's `optionSources` when it lines up with `options`, otherwise
 * derived from `pinnedCount` / `curatedCount` (same rule as the indexer). With only `pinnedCount`
 * (an indexer from before curated ballots) the pins are known and the rest stay null.
 */
export function epochOptionSources(d: {
  options: readonly string[];
  prepared?: boolean;
  pinnedCount?: number | null;
  curatedCount?: number | null;
  optionSources?: unknown;
}): (OptionSource | null)[] {
  const given = d.optionSources;
  if (Array.isArray(given) && given.length === d.options.length) {
    return given.map((x) => ((OPTION_SOURCES as readonly unknown[]).includes(x) ? (x as OptionSource) : null));
  }
  const pinned = d.prepared ? d.pinnedCount : null;
  const curated = d.curatedCount;
  return d.options.map((_, i) => {
    if (pinned === null || pinned === undefined) return null;
    if (i < pinned) return "pinned";
    if (curated === null || curated === undefined) return null;
    return i < pinned + curated ? "curated" : "rotation";
  });
}

export function toEpochDetail(v: unknown): EpochDetail | null {
  if (!isRecord(v) || v.epoch === undefined) return null;
  const p = isRecord(v.poll) ? v.poll : null;
  const options = strList(v.options) ?? [];
  const prepared = bool(v.prepared) || options.length > 0;
  const pinnedCount = countOrNull(v.pinnedCount);
  const curatedCount = countOrNull(v.curatedCount);
  const ballotSize = countOrNull(v.ballotSize);
  return {
    ...v,
    epoch: dec(v.epoch),
    options,
    poll: p && {
      opened: bool(p.opened),
      closed: bool(p.closed),
      isFinal: bool(p.isFinal),
      optionCount: num(p.optionCount) ?? 0,
      counts: Array.isArray(p.counts) ? p.counts.map(dec) : null,
      ballotCount: num(p.ballotCount) ?? 0,
      scheme: str(p.scheme),
    },
    voterCount: num(v.voterCount),
    start: num(v.start),
    end: num(v.end),
    votingOpensAt: num(v.votingOpensAt),
    length: num(v.length),
    votingWindow: num(v.votingWindow),
    holdWindow: num(v.holdWindow),
    snapshot: num(v.snapshot),
    winningCause: nonZero(v.winningCause ?? v.winner, ZERO_BYTES32),
    finalized: typeof v.finalized === "boolean" ? v.finalized : undefined,
    prepared,
    poolSize: v.poolSize === undefined || v.poolSize === null ? undefined : dec(v.poolSize),
    pinnedCount,
    curatedCount,
    ballotSize,
    optionSources: epochOptionSources({ options, prepared, pinnedCount, curatedCount, optionSources: v.optionSources }),
  };
}

/** `ITakeoverGovernor.State`, in enum order. `Superseded`: a newer proposal for the token was executed. */
export const TAKEOVER_STATES = ["None", "Active", "Closing", "Defeated", "Succeeded", "Executed", "Canceled", "Expired", "Superseded"] as const;
export type TakeoverState = (typeof TAKEOVER_STATES)[number];

/** Accepts the numeric enum or its name (any case). */
export function takeoverStateName(v: unknown): TakeoverState | "Unknown" {
  if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) return TAKEOVER_STATES[Number(v)] ?? "Unknown";
  if (typeof v === "string") return TAKEOVER_STATES.find((s) => s.toLowerCase() === v.toLowerCase()) ?? "Unknown";
  return "Unknown";
}

export function toTakeover(v: unknown): TakeoverItem | null {
  if (!isRecord(v) || v.proposalId === undefined) return null;
  return {
    proposalId: dec(v.proposalId),
    token: str(v.token) ?? "",
    proposer: str(v.proposer) ?? "",
    newController: str(v.newController) ?? "",
    start: num(v.start),
    end: num(v.end),
    executionDeadline: num(v.executionDeadline),
    snapshot: num(v.snapshot),
    lookbackSnapshot: num(v.lookbackSnapshot),
    quorumWeight: dec(v.quorumWeight),
    circulatingWeight: v.circulatingWeight === undefined || v.circulatingWeight === null ? undefined : dec(v.circulatingWeight),
    forWeight: dec(v.forWeight),
    againstWeight: dec(v.againstWeight),
    closed: bool(v.closed),
    tallied: bool(v.tallied),
    executed: bool(v.executed),
    canceled: bool(v.canceled),
    ballotCount: num(v.ballotCount) ?? 0,
    state: takeoverStateName(v.state),
  };
}

export function toQuoteAsset(v: unknown): QuoteAssetRow | null {
  if (!isRecord(v)) return null;
  const asset = str(v.asset) ?? str(v.address);
  if (!asset) return null;
  return { asset, kind: num(v.kind), active: v.active !== false, decimals: num(v.decimals) };
}

export function toActivity(v: unknown): ActivityItem | null {
  if (!isRecord(v) || v.id === undefined || typeof v.kind !== "string") return null;
  const { id, kind, token, timestamp, txHash, ...rest } = v;
  return {
    id: String(id),
    kind,
    token: str(token),
    timestamp: toSeconds(timestamp),
    txHash: str(txHash),
    data: isRecord(v.data) ? v.data : rest,
  };
}

/** One swap on a token's pool (`/api/tokens/:address/trades`). Raw amounts in base units. */
export interface MarketTrade {
  id: string;
  side: "buy" | "sell";
  /** Transaction sender (a smart account shows its bundler). */
  trader: string;
  tokenAmount: bigint;
  quote: string;
  quoteAmount: bigint;
  quoteDecimals: number | null;
  /** Quote per whole token after the swap; null until the quote's decimals are known. */
  price: number | null;
  timestamp: number;
  txHash: string;
}

export type HolderLabel = "pool" | "creator" | "burn" | "vault";

export interface TokenHolder {
  rank: number;
  account: string;
  balance: bigint;
  /** Percent of supply. */
  share: number;
  label: HolderLabel | null;
}

export interface HolderSummary {
  holders: number;
  newHolders24h: number;
  supply: bigint;
  poolShare: number;
  creatorShare: number;
  contractShare: number;
  /** Ten largest holders excluding the pool, burn address and platform vaults. */
  top10Share: number;
  buckets: { label: string; holders: number; share: number }[];
  history: { day: number; holders: number }[];
}

export interface MarketHour {
  hour: number;
  buys: number;
  sells: number;
  buyQuote: bigint;
  sellQuote: bigint;
  /** Pool ticks at the hour's first trade, highest, lowest and last (see `candlesFromHours`). */
  openTick: number | null;
  highTick: number | null;
  lowTick: number | null;
  closeTick: number | null;
  closePrice: number | null;
}

export interface MarketSnapshot {
  quote: string | null;
  quoteDecimals: number | null;
  price: number | null;
  lastTradeAt: number | null;
  /** Totals since the first trade; null before it (older indexers omit it). */
  lifetime: { trades: number; buys: number; sells: number; volumeQuote: bigint } | null;
  window: { hours: number; trades: number; buys: number; sells: number; buyQuote: bigint; sellQuote: bigint; volumeQuote: bigint; buyShare: number | null };
  hourly: MarketHour[];
}

const HOLDER_LABELS: readonly HolderLabel[] = ["pool", "creator", "burn", "vault"];

/** Decimal string or safe integer to bigint; 0n for anything else. */
function big(v: unknown): bigint {
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  return 0n;
}

const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function toMarketTrade(v: unknown): MarketTrade | null {
  if (!isRecord(v) || typeof v.id !== "string" || (v.side !== "buy" && v.side !== "sell")) return null;
  const trader = str(v.trader);
  const txHash = str(v.txHash);
  const timestamp = toSeconds(v.timestamp);
  if (!trader || !txHash || timestamp === undefined) return null;
  return {
    id: v.id,
    side: v.side,
    trader,
    tokenAmount: big(v.tokenAmount),
    quote: str(v.quote) ?? "",
    quoteAmount: big(v.quoteAmount),
    quoteDecimals: finite(v.quoteDecimals),
    price: finite(v.price),
    timestamp,
    txHash,
  };
}

export function toHolder(v: unknown): TokenHolder | null {
  if (!isRecord(v)) return null;
  const account = str(v.account);
  const rank = num(v.rank);
  if (!account || rank === undefined) return null;
  const label = HOLDER_LABELS.find((l) => l === v.label) ?? null;
  return { rank, account, balance: big(v.balance), share: finite(v.share) ?? 0, label };
}

export function toHolderSummary(v: unknown): HolderSummary | null {
  if (!isRecord(v) || num(v.holders) === undefined) return null;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter(isRecord) : []);
  return {
    holders: num(v.holders)!,
    newHolders24h: num(v.newHolders24h) ?? 0,
    supply: big(v.supply),
    poolShare: finite(v.poolShare) ?? 0,
    creatorShare: finite(v.creatorShare) ?? 0,
    contractShare: finite(v.contractShare) ?? 0,
    top10Share: finite(v.top10Share) ?? 0,
    buckets: list(v.buckets).map((b) => ({ label: str(b.label) ?? "", holders: num(b.holders) ?? 0, share: finite(b.share) ?? 0 })),
    history: list(v.history).flatMap((d) => {
      const day = toSeconds(d.day);
      const holders = num(d.holders);
      return day === undefined || holders === undefined ? [] : [{ day, holders }];
    }),
  };
}

export function toMarketSnapshot(v: unknown): MarketSnapshot | null {
  if (!isRecord(v) || !isRecord(v.window)) return null;
  const w = v.window;
  return {
    quote: str(v.quote) ?? null,
    quoteDecimals: finite(v.quoteDecimals),
    price: finite(v.price),
    lastTradeAt: toSeconds(v.lastTradeAt) ?? null,
    lifetime: isRecord(v.lifetime)
      ? { trades: num(v.lifetime.trades) ?? 0, buys: num(v.lifetime.buys) ?? 0, sells: num(v.lifetime.sells) ?? 0, volumeQuote: big(v.lifetime.volumeQuote) }
      : null,
    window: {
      hours: num(w.hours) ?? 0,
      trades: num(w.trades) ?? 0,
      buys: num(w.buys) ?? 0,
      sells: num(w.sells) ?? 0,
      buyQuote: big(w.buyQuote),
      sellQuote: big(w.sellQuote),
      volumeQuote: big(w.volumeQuote),
      buyShare: finite(w.buyShare),
    },
    hourly: (Array.isArray(v.hourly) ? v.hourly.filter(isRecord) : []).flatMap((h) => {
      const hour = toSeconds(h.hour);
      if (hour === undefined) return [];
      return [
        {
          hour,
          buys: num(h.buys) ?? 0,
          sells: num(h.sells) ?? 0,
          buyQuote: big(h.buyQuote),
          sellQuote: big(h.sellQuote),
          openTick: finite(h.openTick),
          highTick: finite(h.highTick),
          lowTick: finite(h.lowTick),
          closeTick: finite(h.closeTick),
          closePrice: finite(h.closePrice),
        },
      ];
    }),
  };
}

/** Search results carry `id`; /api/causes rows carry `causeId`. */
export function toCause(v: unknown): CauseSummary | null {
  if (!isRecord(v)) return null;
  const id = str(v.id) ?? str(v.causeId);
  if (id === undefined) return null;
  return {
    name: str(v.name) ?? id,
    causeId: id,
    orgId: str(v.orgId) ?? null,
    address: str(v.address) ?? str(v.payout) ?? null,
    isDeployed: v.isDeployed === true || v.active === true,
  };
}

/** Tolerates `{items, nextCursor}`, a keyed list, or a bare array. */
export function toPage<T>(body: unknown, map: (v: unknown) => T | null): Page<T> {
  const raw = Array.isArray(body)
    ? body
    : isRecord(body)
      ? (Object.values(body).find(Array.isArray) as unknown[] | undefined) ?? []
      : [];
  const cursor = isRecord(body) ? (body.nextCursor ?? body.next) : null;
  return {
    items: raw.map(map).filter((x): x is T => x !== null),
    nextCursor: typeof cursor === "string" && cursor !== "" ? cursor : null,
  };
}

export class IndexerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface IndexerClientOptions {
  fetchImpl?: typeof fetch;
  /** Per-request timeout; a function is re-read on every request (e.g. longer while routed through a mixnet). */
  timeoutMs?: number | (() => number);
}

export class IndexerClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: () => number;
  /** Index of the last base URL that answered; tried first next time. */
  private preferred = 0;

  constructor(
    readonly baseUrls: string[],
    opts: IndexerClientOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    const t = opts.timeoutMs ?? 8000;
    this.timeoutMs = typeof t === "function" ? t : () => t;
  }

  /** GET with failover. 4xx answers are definitive (no failover); network errors and 5xx fail over. */
  async get(path: string, params: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
    const suffix = `${path}${qs.size ? `?${qs}` : ""}`;
    // No indexer configured: fail the request (callers fall back to chain reads or show their
    // unavailable state) rather than the constructor, which runs while the app renders and took
    // down every page with an "Application error".
    if (this.baseUrls.length === 0) throw new IndexerError("No indexer configured");
    let lastError: unknown;
    for (let i = 0; i < this.baseUrls.length; i++) {
      const idx = (this.preferred + i) % this.baseUrls.length;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs());
      try {
        const res = await this.fetchImpl(`${this.baseUrls[idx]}${suffix}`, {
          headers: { accept: "application/json" },
          signal: ctl.signal,
        });
        if (res.status >= 500) {
          lastError = new IndexerError(`Indexer responded ${res.status}`, res.status);
          continue;
        }
        if (!res.ok) throw new IndexerError(`Indexer responded ${res.status}`, res.status);
        this.preferred = idx;
        return await res.json();
      } catch (e) {
        if (e instanceof IndexerError) throw e;
        lastError = e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof Error ? lastError : new IndexerError("Indexer unreachable");
  }

  async health(): Promise<boolean> {
    try {
      await this.get("/health");
      return true;
    } catch {
      return false;
    }
  }

  async tokens(opts: { cursor?: string; limit?: number } = {}): Promise<Page<TokenSummary>> {
    return toPage(await this.get("/api/tokens", opts), toToken);
  }

  async token(address: string): Promise<TokenSummary | null> {
    try {
      return toToken(await this.get(`/api/tokens/${address}`));
    } catch (e) {
      if (e instanceof IndexerError && e.status === 404) return null;
      throw e;
    }
  }

  /** Token with its profile and shortlists; null when unknown. */
  async tokenDetail(address: string): Promise<TokenDetail | null> {
    return this.orNull(async () => toTokenDetail(await this.get(`/api/tokens/${address}`)));
  }

  /** Token by ENS label; null when no token has it. */
  async tokenByLabel(label: string): Promise<TokenDetail | null> {
    return this.orNull(async () => toTokenDetail(await this.get(`/api/tokens/by-label/${encodeURIComponent(label)}`)));
  }

  async epochDetail(token: string, epoch: string | number | bigint): Promise<EpochDetail | null> {
    return this.orNull(async () => toEpochDetail(await this.get(`/api/epochs/${token}/${epoch}`)));
  }

  async takeovers(token: string): Promise<TakeoverItem[]> {
    return toPage(await this.get(`/api/takeovers/${token}`), toTakeover).items;
  }

  /** Allowlisted quote assets (root-level legacy route). */
  async quoteAssets(): Promise<QuoteAssetRow[]> {
    return toPage(await this.get("/quote-assets", { active: "true" }), toQuoteAsset).items;
  }

  /** Trades of a token, newest first. "My trades" filter this list in the browser (docs/PRIVACY.md). */
  async trades(token: string, opts: { cursor?: string; limit?: number; side?: "buy" | "sell" } = {}): Promise<Page<MarketTrade>> {
    return toPage(await this.get(`/api/tokens/${token}/trades`, opts), toMarketTrade);
  }

  /** Largest holders with share of supply; `exclude: "contracts"` leaves out the pool and vaults. */
  async holders(token: string, opts: { limit?: number; exclude?: "contracts" } = {}): Promise<{ holders: number; supply: bigint; items: TokenHolder[] }> {
    const body = await this.get(`/api/tokens/${token}/holders`, opts);
    const page = toPage(body, toHolder);
    const b = isRecord(body) ? body : {};
    return { holders: num(b.holders) ?? 0, supply: big(b.supply), items: page.items };
  }

  /** Holder concentration and bands; null before the token's first transfer. */
  async holderSummary(token: string): Promise<HolderSummary | null> {
    return this.orNull(async () => toHolderSummary(await this.get(`/api/tokens/${token}/holders/summary`)));
  }

  /** Hourly volume, buy share and price over the last `hours` (1–168). */
  async market(token: string, hours = 24): Promise<MarketSnapshot | null> {
    return toMarketSnapshot(await this.get(`/api/tokens/${token}/market`, { hours }));
  }

  private async orNull<T>(fn: () => Promise<T | null>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof IndexerError && e.status === 404) return null;
      throw e;
    }
  }

  async activity(opts: { cursor?: string; limit?: number; token?: string; kind?: ActivityKind } = {}): Promise<Page<ActivityItem>> {
    return toPage(await this.get("/api/activity", opts), toActivity);
  }

  async causes(opts: { cursor?: string; limit?: number } = {}): Promise<Page<CauseSummary>> {
    return toPage(await this.get("/api/causes", opts), toCause);
  }

  async searchCauses(q: string, cursor?: string): Promise<Page<CauseSummary>> {
    return toPage(await this.get("/api/causes/search", { q, cursor }), toCause);
  }

  /** Catalogue summary with per-category and per-region org counts; null without a catalogue. */
  async catalog(): Promise<CatalogSummary | null> {
    return this.orUnavailable(async () => {
      const v = await this.get("/api/catalog");
      if (!isRecord(v) || !Array.isArray(v.categories) || !Array.isArray(v.regions)) return null;
      return v as unknown as CatalogSummary;
    });
  }

  async catalogSearch(q: { q?: string; categories?: string[]; regions?: string[]; offset?: number; limit?: number }): Promise<{ items: CatalogOrg[]; total: number } | null> {
    return this.orUnavailable(async () => {
      const v = await this.get("/api/catalog/search", {
        q: q.q || undefined,
        categories: q.categories?.length ? q.categories.join(",") : undefined,
        regions: q.regions?.length ? q.regions.join(",") : undefined,
        offset: q.offset,
        limit: q.limit,
      });
      return { items: items(v, toCatalogOrg), total: isRecord(v) ? num(v.total) ?? 0 : 0 };
    });
  }

  /** Size of a focus pool (all categories / regions when a list is empty). */
  async catalogPool(categories: string[], regions: string[]): Promise<number | null> {
    return this.orUnavailable(async () => {
      const v = await this.get("/api/catalog/pool", {
        categories: categories.length ? categories.join(",") : undefined,
        regions: regions.length ? regions.join(",") : undefined,
      });
      // A reply without a pool size is "unknown" (null), never an empty pool: zero would block every launch.
      return isRecord(v) ? (num(v.poolSize) ?? null) : null;
    });
  }

  /** An org and its catalogue entries with proofs, by org id, cause id, EIN or Endaoment id. */
  async catalogOrg(id: string): Promise<{ org: CatalogOrg; entries: CatalogEntry[] } | null> {
    return this.orUnavailable(async () =>
      this.orNull(async () => {
        const v = await this.get(`/api/catalog/orgs/${encodeURIComponent(id)}`);
        const org = isRecord(v) ? toCatalogOrg(v.org) : null;
        if (!org || !isRecord(v) || !Array.isArray(v.entries)) return null;
        return { org, entries: v.entries.map(toCatalogEntry).filter((e): e is CatalogEntry => e !== null) };
      }),
    );
  }

  /** Catalogue orgs by cause id, keyed by lowercase cause id. */
  async catalogCauses(causeIds: string[]): Promise<Map<string, CatalogOrg>> {
    const out = new Map<string, CatalogOrg>();
    const ids = [...new Set(causeIds.map((c) => c.toLowerCase()))];
    const pages = await Promise.all(
      catalogCauseChunks(ids).map((chunk) => this.orUnavailable(() => this.get("/api/catalog/causes", { ids: chunk.join(",") }))),
    );
    for (const v of pages) for (const o of items(v, toCatalogOrg)) out.set(o.causeId, o);
    return out;
  }

  /** Catalogue entries with Merkle proofs (`/api/catalog/entries`), at most 100 per call. */
  async catalogEntries(at: { bucket: number; index: number }[]): Promise<{ root: Hex32; items: EntryProof[] }> {
    if (at.length === 0 || at.length > 100) throw new Error("between 1 and 100 catalogue entries per request");
    const v = await this.get("/api/catalog/entries", { at: at.map((e) => `${e.bucket}:${e.index}`).join(",") });
    const root = isRecord(v) ? hex32(v.root) : null;
    if (!root || !isRecord(v) || !Array.isArray(v.items)) throw new IndexerError("Malformed catalogue entries");
    return { root, items: v.items.map(toEntryProof) };
  }

  /** A curator agent's pick leaves with proofs for one epoch and region; null when not published. */
  async agentPicks(label: string, epoch: bigint, region: string): Promise<{ picksRoot: Hex32; items: PickProof[] } | null> {
    if (!/^[a-z-]{1,32}$/.test(label) || !/^[a-z-]{1,32}$/.test(region)) throw new Error("invalid agent label or region");
    return this.orNull(async () => {
      const v = await this.get(`/api/agents/${label}/picks/${epoch}/${region}`);
      const picksRoot = isRecord(v) ? hex32(v.picksRoot) : null;
      if (!picksRoot || !isRecord(v) || !Array.isArray(v.items) || v.items.length > 32) throw new IndexerError("Malformed agent picks");
      return { picksRoot, items: v.items.map(toPickProof) };
    });
  }

  /** Null instead of throwing when the indexer has no catalogue loaded (503). */
  private async orUnavailable<T>(fn: () => Promise<T | null>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof IndexerError && e.status === 503) return null;
      throw e;
    }
  }

  async epochs(token: string): Promise<unknown> {
    return this.get(`/api/epochs/${token}`);
  }

  async epoch(token: string, epoch: string | number): Promise<unknown> {
    return this.get(`/api/epochs/${token}/${epoch}`);
  }

  async stats(): Promise<Stats> {
    const body = await this.get("/api/stats");
    return isRecord(body) ? body : {};
  }

  streamUrl(index = this.preferred): string {
    return `${this.baseUrls[index % this.baseUrls.length]}/api/activity/stream`;
  }
}

/** Display label: "Name (SYM)" when known, otherwise a shortened address. */
export function label(t: Pick<TokenSummary, "address" | "name" | "symbol">): string {
  if (t.name || t.symbol) return `${t.name}${t.symbol ? ` (${t.symbol})` : ""}`.trim();
  return t.address.length > 12 ? `${t.address.slice(0, 6)}...${t.address.slice(-4)}` : t.address;
}
