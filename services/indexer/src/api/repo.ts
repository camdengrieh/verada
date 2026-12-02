import { db } from "ponder:api";
import * as rawSchema from "ponder:schema";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, lt, lte, or, sql } from "ponder";
import { donationAssetOrDefault } from "@varada/sdk";
import type { Hex } from "viem";
import type { Cursor } from "./cursor";
import {
  type ActivityItem,
  type ActivityKind,
  type ActivityQuery,
  type Repo,
  mergeTokenActivity,
  tieMode,
} from "./types";

const { default: _interop, ...schema } = rawSchema as typeof rawSchema & { default?: unknown };
const {
  token,
  feeTotal,
  feeCollection,
  feeConsolidation,
  cause,
  epoch,
  donation,
  vote,
  tokenProfile,
  tokenTextRecord,
  profileUpdate,
  epochSchedule,
  timingSetting,
  epochOption,
  shortlist,
  ballotSizeCap,
  tokenBallotSize,
  tokenFocus,
  poll,
  ballot,
  takeoverProposal,
  takeoverToken,
  causePoolAttribution,
  trade,
  liveCauseTotal,
  liveDonation,
} = schema;

/** The governor's epoch schedule segments, by start epoch. Empty until it was seen live. */
async function loadSchedule() {
  const rows = await db
    .select({
      startEpoch: epochSchedule.startEpoch,
      startTime: epochSchedule.startTime,
      length: epochSchedule.length,
      votingWindow: epochSchedule.votingWindow,
      holdWindow: epochSchedule.holdWindow,
    })
    .from(epochSchedule)
    .orderBy(asc(epochSchedule.startEpoch));
  return rows as import("@varada/sdk").EpochSegment[];
}

/** Byte-wise collation so SQL ordering matches the JS string comparison used for cursors. */
const collated = (expr: unknown) => sql`${expr} COLLATE "C"`;

interface Spec {
  table: any;
  ts: any;
  key: any;
  token: any;
  where?: any;
  toItem(row: any): ActivityItem;
}

const SPECS: Record<ActivityKind, Spec> = {
  launch: {
    table: token,
    ts: token.createdAt,
    key: token.address,
    token: token.address,
    toItem: (r) => ({
      id: `launch:${r.address}`,
      kind: "launch",
      timestamp: r.createdAt,
      token: r.address,
      txHash: r.txHash,
      data: {
        creator: r.creator,
        pool: r.pool,
        hook: r.hook,
        lpTokenId: r.lpTokenId,
        feeBps: r.feeBps,
        donationAsset: donationAssetOrDefault(r.donationAsset),
        metadataUri: r.metadataUri,
        blockNumber: r.createdBlock,
      },
    }),
  },
  fees: {
    table: feeCollection,
    ts: feeCollection.timestamp,
    key: feeCollection.id,
    token: feeCollection.token,
    toItem: (r) => ({
      id: `fees:${r.id}`,
      kind: "fees",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      data: { currency: r.currency, platformAmount: r.platformAmount, causeAmount: r.causeAmount },
    }),
  },
  consolidated: {
    table: feeConsolidation,
    ts: feeConsolidation.timestamp,
    key: feeConsolidation.id,
    token: feeConsolidation.token,
    toItem: (r) => ({
      id: `consolidated:${r.id}`,
      kind: "consolidated",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      data: { currencyIn: r.currencyIn, amountIn: r.amountIn, settlementOut: r.settlementOut },
    }),
  },
  donation: {
    table: donation,
    ts: donation.timestamp,
    key: donation.id,
    token: donation.token,
    toItem: (r) => ({
      id: `donation:${r.id}`,
      kind: "donation",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      data: { epoch: r.epoch, causeId: r.causeId, payout: r.payout, amount: r.amount },
    }),
  },
  vote: {
    table: vote,
    ts: vote.timestamp,
    key: vote.id,
    token: vote.token,
    toItem: (r) => ({
      id: `vote:${r.id}`,
      kind: "vote",
      timestamp: r.timestamp,
      token: r.token,
      txHash: null,
      data: { epoch: r.epoch, voteRef: r.voteRef },
    }),
  },
  epoch: {
    table: epoch,
    ts: epoch.finalizedAt,
    key: sql`(${epoch.token} || ':' || ${epoch.epoch}::text)`,
    token: epoch.token,
    where: isNotNull(epoch.finalizedAt),
    toItem: (r) => ({
      id: `epoch:${r.token}:${r.epoch}`,
      kind: "epoch",
      timestamp: r.finalizedAt,
      token: r.token,
      txHash: null,
      data: {
        epoch: r.epoch,
        winningCauseId: r.winningCauseId,
        voteCount: r.voteCount,
        donatedAmount: r.donatedAmount,
        donatedAt: r.donatedAt,
      },
    }),
  },
  token_registered: {
    table: tokenProfile,
    ts: tokenProfile.registeredAt,
    key: tokenProfile.token,
    token: tokenProfile.token,
    toItem: (r) => ({
      id: `token_registered:${r.token}`,
      kind: "token_registered",
      timestamp: r.registeredAt,
      token: r.token,
      txHash: r.txHash,
      data: { label: r.label, labelhash: r.labelhash },
    }),
  },
  profile_updated: {
    table: profileUpdate,
    ts: profileUpdate.timestamp,
    key: profileUpdate.id,
    token: profileUpdate.token,
    toItem: (r) => ({
      id: `profile_updated:${r.id}`,
      kind: "profile_updated",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      data: { field: r.field, key: r.key, value: r.value },
    }),
  },
  epoch_opened: {
    table: epoch,
    ts: epoch.openedAt,
    key: sql`(${epoch.token} || ':' || ${epoch.epoch}::text)`,
    token: epoch.token,
    where: isNotNull(epoch.openedAt),
    toItem: (r) => ({
      id: `epoch_opened:${r.token}:${r.epoch}`,
      kind: "epoch_opened",
      timestamp: r.openedAt,
      token: r.token,
      txHash: null,
      data: { epoch: r.epoch, governor: r.governor, scheme: r.scheme },
    }),
  },
  epoch_closed: {
    table: epoch,
    ts: epoch.closedAt,
    key: sql`(${epoch.token} || ':' || ${epoch.epoch}::text)`,
    token: epoch.token,
    where: isNotNull(epoch.closedAt),
    toItem: (r) => ({
      id: `epoch_closed:${r.token}:${r.epoch}`,
      kind: "epoch_closed",
      timestamp: r.closedAt,
      token: r.token,
      txHash: null,
      data: { epoch: r.epoch, voterCount: r.voterCount },
    }),
  },
  takeover_proposed: {
    table: takeoverProposal,
    ts: takeoverProposal.createdAt,
    key: sql`(${takeoverProposal.proposalId}::text)`,
    token: takeoverProposal.token,
    toItem: (r) => ({
      id: `takeover_proposed:${r.proposalId}`,
      kind: "takeover_proposed",
      timestamp: r.createdAt,
      token: r.token,
      txHash: r.txHash,
      data: {
        proposalId: r.proposalId,
        proposer: r.proposer,
        newController: r.newController,
        start: r.start,
        end: r.end,
        quorumWeight: r.quorumWeight,
      },
    }),
  },
  takeover_executed: {
    table: takeoverProposal,
    ts: takeoverProposal.executedAt,
    key: sql`(${takeoverProposal.proposalId}::text)`,
    token: takeoverProposal.token,
    where: isNotNull(takeoverProposal.executedAt),
    toItem: (r) => ({
      id: `takeover_executed:${r.proposalId}`,
      kind: "takeover_executed",
      timestamp: r.executedAt,
      token: r.token,
      txHash: null,
      data: {
        proposalId: r.proposalId,
        newController: r.newController,
        forWeight: r.forWeight,
        againstWeight: r.againstWeight,
      },
    }),
  },
  tally_submitted: {
    table: poll,
    ts: poll.finalAt,
    key: sql`(${poll.governor} || ':' || ${poll.token} || ':' || ${poll.scope}::text)`,
    token: poll.token,
    where: isNotNull(poll.finalAt),
    toItem: (r) => ({
      id: `tally_submitted:${r.governor}:${r.token}:${r.scope}`,
      kind: "tally_submitted",
      timestamp: r.finalAt,
      token: r.token,
      txHash: null,
      data: {
        governor: r.governor,
        scope: r.scope,
        optionCount: r.optionCount,
        ballotCount: r.ballotCount,
        counts: r.counts,
      },
    }),
  },
  trade: {
    table: trade,
    ts: trade.timestamp,
    key: trade.id,
    token: trade.token,
    toItem: (r) => ({
      id: `trade:${r.id}`,
      kind: "trade",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      data: {
        side: r.side,
        trader: r.trader,
        tokenAmount: r.tokenAmount,
        quote: r.quote,
        quoteAmount: r.quoteAmount,
        tick: r.tick,
      },
    }),
  },
  live_donation: {
    table: liveDonation,
    ts: liveDonation.timestamp,
    key: liveDonation.id,
    token: liveDonation.token,
    toItem: (r) => ({
      id: `live_donation:${r.id}`,
      kind: "live_donation",
      timestamp: r.timestamp,
      token: r.token,
      txHash: r.txHash,
      // The vault's `Donated` carries no donor, so nothing here identifies a wallet.
      data: { causeId: r.causeId, org: r.org, amount: r.amount, orgDeployed: r.orgDeployed, inSwap: r.inSwap },
    }),
  },
};

function cursorCondition(kind: ActivityKind, spec: Spec, before?: Cursor) {
  if (!before) return undefined;
  const ts = BigInt(before.t);
  const sep = before.k.indexOf(":");
  const cursorKind = sep < 0 ? "" : before.k.slice(0, sep);
  const cursorKey = sep < 0 ? before.k : before.k.slice(sep + 1);
  const mode = tieMode(kind, cursorKind);
  if (mode === "none") return lt(spec.ts, ts);
  if (mode === "all") return lte(spec.ts, ts);
  return or(
    lt(spec.ts, ts),
    and(eq(spec.ts, ts), sql`${collated(spec.key)} < ${cursorKey}`),
  );
}

const cmp = (a: ActivityItem, b: ActivityItem) =>
  a.timestamp !== b.timestamp ? (a.timestamp > b.timestamp ? -1 : 1) : a.id > b.id ? -1 : a.id < b.id ? 1 : 0;

async function listActivity(q: ActivityQuery): Promise<ActivityItem[]> {
  const kinds = q.kinds?.length ? q.kinds : (Object.keys(SPECS) as ActivityKind[]);
  const parts = await Promise.all(
    kinds.map(async (kind) => {
      const spec = SPECS[kind];
      const rows = await db
        .select()
        .from(spec.table)
        .where(
          and(
            spec.where,
            q.token ? eq(spec.token, q.token) : undefined,
            cursorCondition(kind, spec, q.before),
          ),
        )
        .orderBy(desc(spec.ts), desc(collated(spec.key)))
        .limit(q.limit);
      return rows.map((r: unknown) => spec.toItem(r));
    }),
  );
  const items = parts.flat().sort(cmp).slice(0, q.limit);
  return withDonationAsset(items);
}

/**
 * Tags every token-keyed item with `data.donationAsset` ('usdc' | 'eth'), the unit of its money
 * amounts (fees, credits, donations, settlements). One query for all tokens on the page. Trades
 * carry quote-asset amounts and the tag is unused there.
 */
async function withDonationAsset(items: ActivityItem[]): Promise<ActivityItem[]> {
  const tokens = [...new Set(items.filter((i) => i.data.donationAsset === undefined).map((i) => i.token))];
  if (tokens.length === 0) return items;
  const rows = await db.select({ address: token.address, donationAsset: token.donationAsset }).from(token).where(inArray(token.address, tokens));
  const by = new Map(rows.map((r) => [r.address.toLowerCase(), donationAssetOrDefault(r.donationAsset)]));
  return items.map((i) => (i.data.donationAsset === undefined ? { ...i, data: { ...i.data, donationAsset: by.get(i.token.toLowerCase()) ?? "usdc" } } : i));
}

const big = (v: unknown) => BigInt((v ?? 0) as string | number | bigint);

export const repo: Repo = {
  async listTokens({ before, limit }) {
    const cond = before
      ? or(
          lt(token.createdAt, BigInt(before.t)),
          and(
            eq(token.createdAt, BigInt(before.t)),
            sql`${collated(token.address)} < ${before.k}`,
          ),
        )
      : undefined;
    return db
      .select()
      .from(token)
      .where(cond)
      .orderBy(desc(token.createdAt), desc(collated(token.address)))
      .limit(limit);
  },
  async getToken(address) {
    const [row] = await db.select().from(token).where(eq(token.address, address)).limit(1);
    if (!row) return null;
    const [fees] = await db.select().from(feeTotal).where(eq(feeTotal.token, address)).limit(1);
    const textRecords = await db
      .select({ key: tokenTextRecord.key, value: tokenTextRecord.value })
      .from(tokenTextRecord)
      .where(eq(tokenTextRecord.token, address))
      .orderBy(asc(tokenTextRecord.key));
    const [own] = await db.select().from(shortlist).where(eq(shortlist.token, address)).limit(1);
    const [focus] = await db
      .select({ categoryMask: tokenFocus.categoryMask, regionMask: tokenFocus.regionMask })
      .from(tokenFocus)
      .where(eq(tokenFocus.token, address))
      .limit(1);
    const epochSegments = await loadSchedule();
    const [cap] = await db
      .select({ cap: ballotSizeCap.cap })
      .from(ballotSizeCap)
      .where(eq(ballotSizeCap.id, "epoch_governor"))
      .limit(1);
    const [choice] = await db
      .select({ choice: tokenBallotSize.choice, effectiveFrom: tokenBallotSize.effectiveFrom })
      .from(tokenBallotSize)
      .where(eq(tokenBallotSize.token, address))
      .limit(1);
    const schedule = (
      v: { causeIds: Hex[]; effectiveFrom: bigint | null; previousCauseIds: Hex[] } | undefined,
    ) =>
      v
        ? { causeIds: v.causeIds, effectiveFrom: v.effectiveFrom, previousCauseIds: v.previousCauseIds }
        : null;
    return {
      token: row,
      feeTotals: fees ?? null,
      textRecords,
      shortlist: schedule(own),
      focus: focus ?? null,
      schedule: epochSegments,
      ballotSize: {
        cap: cap?.cap ?? null,
        choice: choice?.choice ?? null,
        choiceEffectiveFrom: choice?.effectiveFrom ?? null,
      },
    };
  },
  getEpochSchedule: loadSchedule,
  async getTimingSettings() {
    return db
      .select({ id: timingSetting.id, value: timingSetting.value, setAt: timingSetting.setAt })
      .from(timingSetting)
      .orderBy(asc(timingSetting.id));
  },
  async findTokenByLabel(label) {
    const [row] = await db
      .select({ address: token.address })
      .from(token)
      .where(eq(token.label, label))
      .limit(1);
    return row?.address ?? null;
  },
  async feeTotalsFor(addresses: Hex[]) {
    if (addresses.length === 0) return [];
    return db.select().from(feeTotal).where(inArray(feeTotal.token, addresses));
  },
  listActivity,
  async listCauses() {
    return db.select().from(cause).orderBy(cause.addedAt);
  },
  async listEpochs(t, { before, limit }) {
    return db
      .select()
      .from(epoch)
      .where(and(eq(epoch.token, t), before !== undefined ? lt(epoch.epoch, before) : undefined))
      .orderBy(desc(epoch.epoch))
      .limit(limit);
  },
  async getEpoch(t, n) {
    const [row] = await db
      .select()
      .from(epoch)
      .where(and(eq(epoch.token, t), eq(epoch.epoch, n)))
      .limit(1);
    if (!row) return null;
    const donations = await db
      .select()
      .from(donation)
      .where(and(eq(donation.token, t), eq(donation.epoch, n)))
      .orderBy(desc(donation.timestamp));
    const options = await db
      .select({ causeId: epochOption.causeId, orgId: epochOption.orgId })
      .from(epochOption)
      .where(and(eq(epochOption.token, t), eq(epochOption.epoch, n)))
      .orderBy(asc(epochOption.index));
    const [p] = row.governor
      ? await db
          .select()
          .from(poll)
          .where(and(eq(poll.governor, row.governor), eq(poll.token, t), eq(poll.scope, n)))
          .limit(1)
      : [];
    const epochSegments = await loadSchedule();
    const causePool = await db
      .select()
      .from(causePoolAttribution)
      .where(and(eq(causePoolAttribution.token, t), eq(causePoolAttribution.epoch, n)))
      .orderBy(asc(causePoolAttribution.accrualEpoch));
    const accrued = await db
      .select()
      .from(causePoolAttribution)
      .where(and(eq(causePoolAttribution.token, t), eq(causePoolAttribution.accrualEpoch, n)))
      .orderBy(asc(causePoolAttribution.epoch));
    return {
      epoch: row,
      donations,
      options: options.map((o: { causeId: Hex }) => o.causeId),
      // All or nothing: a row stored without its org id (only `EpochOpened` seen) leaves the list empty.
      optionOrgIds: options.every((o: { orgId: Hex | null }) => o.orgId) ? options.map((o: { orgId: Hex | null }) => o.orgId as Hex) : [],
      poll: p ?? null,
      schedule: epochSegments,
      causePool,
      accrued,
    };
  },
  async listTakeovers(t, limit) {
    return db
      .select()
      .from(takeoverProposal)
      .where(eq(takeoverProposal.token, t))
      .orderBy(desc(takeoverProposal.proposalId))
      .limit(limit);
  },
  async getTakeover(id) {
    const [row] = await db
      .select()
      .from(takeoverProposal)
      .where(eq(takeoverProposal.proposalId, id))
      .limit(1);
    return row ?? null;
  },
  async takeoverExecutions(t) {
    const [row] = await db
      .select({ executions: takeoverToken.executions })
      .from(takeoverToken)
      .where(eq(takeoverToken.token, t))
      .limit(1);
    return row?.executions ?? 0;
  },
  async getPoll(governor, t, scope) {
    const [row] = await db
      .select()
      .from(poll)
      .where(and(eq(poll.governor, governor), eq(poll.token, t), eq(poll.scope, scope)))
      .limit(1);
    return row ?? null;
  },
  async listBallots(governor, t, scope, offset, limit) {
    const rows = await db
      .select()
      .from(ballot)
      .where(and(eq(ballot.governor, governor), eq(ballot.token, t), eq(ballot.scope, scope)))
      .orderBy(asc(ballot.ballotIndex), asc(ballot.castAt), asc(ballot.ballotRef))
      .limit(limit)
      .offset(offset);
    return rows.map((r) => ({
      ballotRef: r.ballotRef as Hex,
      voter: r.voter as Hex,
      weight: r.weight,
      castAt: r.castAt,
      txHash: r.txHash as Hex,
      index: r.ballotIndex ?? null,
      ex: r.ex ?? null,
      ey: r.ey ?? null,
      c: r.c ?? null,
    }));
  },
  async stats() {
    const one = async <T>(p: Promise<T[]>) => (await p)[0]!;
    // Every money sum is split by the token's donation asset: USDC (0) in 6 decimals, ETH (1) in wei.
    const byAsset = (amount: unknown) => ({
      usdc: sql<string>`coalesce(sum(case when ${token.donationAsset} = 1 then 0 else ${amount} end), 0)`,
      eth: sql<string>`coalesce(sum(case when ${token.donationAsset} = 1 then ${amount} else 0 end), 0)`,
    });
    const tokens = await one(db.select({ n: count() }).from(token));
    const platform = byAsset(feeTotal.platformAmount);
    const causeAmt = byAsset(feeTotal.causeAmount);
    const fees = await one(
      db
        .select({ platform: platform.usdc, platformEth: platform.eth, cause: causeAmt.usdc, causeEth: causeAmt.eth })
        .from(feeTotal)
        .leftJoin(token, eq(token.address, feeTotal.token)),
    );
    const consolidated = await one(
      db
        .select({ out: sql<string>`coalesce(sum(${feeConsolidation.settlementOut}), 0)` })
        .from(feeConsolidation),
    );
    const donatedAmt = byAsset(donation.amount);
    const donated = await one(
      db
        .select({ n: count(), amount: donatedAmt.usdc, eth: donatedAmt.eth })
        .from(donation)
        .leftJoin(token, eq(token.address, donation.token)),
    );
    const shareAmt = byAsset(liveCauseTotal.causeShare);
    const liveShare = await one(
      db
        .select({ amount: shareAmt.usdc, eth: shareAmt.eth })
        .from(liveCauseTotal)
        .leftJoin(token, eq(token.address, liveCauseTotal.token)),
    );
    const liveDonatedAmt = byAsset(liveDonation.amount);
    const liveDonated = await one(
      db
        .select({ n: count(), amount: liveDonatedAmt.usdc, eth: liveDonatedAmt.eth })
        .from(liveDonation)
        .leftJoin(token, eq(token.address, liveDonation.token)),
    );
    const votes = await one(db.select({ n: count() }).from(vote));
    const finalized = await one(
      db.select({ n: count() }).from(epoch).where(isNotNull(epoch.finalizedAt)),
    );
    const causes = await one(db.select({ n: count() }).from(cause).where(eq(cause.active, true)));
    return {
      tokens: Number(tokens.n),
      platformFees: big(fees.platform),
      causeFees: big(fees.cause),
      consolidatedUsdc: big(consolidated.out),
      donatedUsdc: big(donated.amount),
      donations: Number(donated.n),
      liveCauseShare: big(liveShare.amount),
      liveDonatedUsdc: big(liveDonated.amount),
      liveDonations: Number(liveDonated.n),
      eth: {
        platformFees: big(fees.platformEth),
        causeFees: big(fees.causeEth),
        donated: big(donated.eth),
        liveCauseShare: big(liveShare.eth),
        liveDonated: big(liveDonated.eth),
      },
      votes: Number(votes.n),
      epochsFinalized: Number(finalized.n),
      causes: Number(causes.n),
    };
  },
  async activeTokens(sinceEpoch, sinceTime) {
    const [fees, voters, curation, pins, launched] = await Promise.all([
      db.select({ t: epoch.token }).from(epoch).where(and(gte(epoch.epoch, sinceEpoch), gt(epoch.causeAttributed, 0n))),
      db.select({ t: epoch.token }).from(epoch).where(and(gte(epoch.epoch, sinceEpoch), gt(epoch.voterCount, 0))),
      db.select({ t: epoch.token }).from(epoch).where(and(gte(epoch.epoch, sinceEpoch), isNotNull(epoch.curationSkipAt))),
      db.select({ t: shortlist.token }).from(shortlist).where(gte(shortlist.updatedAt, sinceTime)),
      db.select({ t: token.address }).from(token).where(gte(token.createdAt, sinceTime)),
    ]);
    const ts = (rows: { t: Hex }[]) => rows.map((r) => r.t);
    return mergeTokenActivity({ fees: ts(fees), voters: ts(voters), pins: ts(pins), launched: ts(launched), curation: ts(curation) });
  },
};
