/**
 * Pure selection logic for the home page sections: which coins to feature, which cause categories
 * to show first, and which curator reports make the "From the curator agents" strip.
 */
import { CATEGORIES } from "@varada/sdk";
import type { AgentPick, AgentReport, AgentSummary } from "./agents";
import type { CategoryTotal } from "./causes-client";
import { raisedScaled } from "./discover";
import type { DiscoverPage, DiscoverToken } from "./discover-client";

/**
 * Featured coins. Neither the indexer nor the app config has a "featured" or editorial list, so
 * the strip is derived from the market list (`/api/discover?sort=raised`): coins ranked by what
 * they have given to charity, in dollars (ETH donations folded in at the live price, since the
 * indexer's own `raised` order compares raw ETH and USDC units), then by trades in the last 24
 * hours. A coin that has neither raised nor traded is not featured. Without market data (the
 * plain-list or chain fallback) nothing is ranked, so nothing is featured.
 */
export function featuredCoins(page: Pick<DiscoverPage, "items" | "source"> | null | undefined, ethUsd: number | null | undefined, n = 4): DiscoverToken[] {
  if (!page || page.source !== "market") return [];
  return page.items
    .map((t, i) => ({ t, i, raised: raisedScaled(t, ethUsd), trades: t.market?.trades24h ?? 0 }))
    .filter((x) => x.raised > 0n || x.trades > 0)
    .sort((a, b) => (a.raised !== b.raised ? (a.raised > b.raised ? -1 : 1) : b.trades - a.trades || a.i - b.i))
    .slice(0, n)
    .map((x) => x.t);
}

/**
 * Category slugs for the home page's short grid: most given first (when the leaderboard reports
 * per-category totals), then the most charities in the catalogue, then catalogue order.
 */
export function topCategories(
  totals: readonly Pick<CategoryTotal, "slug" | "donated">[] | undefined,
  counts: readonly { slug: string; orgs: number }[] | undefined,
  n = 8,
): string[] {
  const given = new Map((totals ?? []).map((t) => [t.slug, t.donated]));
  const orgs = new Map((counts ?? []).map((c) => [c.slug, c.orgs]));
  return CATEGORIES.map((c, i) => ({ slug: c.slug, i, given: given.get(c.slug) ?? 0n, orgs: orgs.get(c.slug) ?? 0 }))
    .sort((a, b) => (a.given !== b.given ? (a.given > b.given ? -1 : 1) : b.orgs - a.orgs || a.i - b.i))
    .slice(0, n)
    .map((x) => x.slug);
}

/** The agents with the newest published reports: highest epoch first, then category order. */
export function latestReporters<T extends Pick<AgentSummary, "latest" | "categoryBit">>(agents: readonly T[] | undefined, n = 3): T[] {
  const epoch = (a: T) => (a.latest && /^\d+$/.test(a.latest.epoch) ? BigInt(a.latest.epoch) : -1n);
  return (agents ?? [])
    .filter((a) => epoch(a) >= 0n)
    .sort((a, b) => {
      const ea = epoch(a);
      const eb = epoch(b);
      return ea !== eb ? (ea > eb ? -1 : 1) : a.categoryBit - b.categoryBit;
    })
    .slice(0, n);
}

/** A report's best picks across its regions, one entry per charity (its best score), highest first. */
export function reportTopPicks(report: Pick<AgentReport, "regions"> | null | undefined, n = 3): AgentPick[] {
  const best = new Map<string, AgentPick>();
  for (const r of report?.regions ?? []) {
    for (const p of r.picks) {
      const k = p.orgId.toLowerCase();
      const seen = best.get(k);
      if (!seen || p.score > seen.score) best.set(k, p);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.rank - b.rank).slice(0, n);
}

/** True when every region of the report verified against its on-chain root; undefined without regions. */
export function reportVerified(report: Pick<AgentReport, "regions"> | null | undefined): boolean | undefined {
  if (!report || report.regions.length === 0) return undefined;
  return report.regions.every((r) => r.verified);
}

/**
 * Plain text from a little markdown (report intros are LLM-written): drops headings, emphasis,
 * code marks, images and link targets, collapses whitespace and cuts at a word boundary.
 */
export function plainExcerpt(markdown: string, max = 220): string {
  const text = markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "")}…`;
}

/** The summary to quote for a report: its intro, or the first region summary when the intro is empty. */
export function reportSummary(report: Pick<AgentReport, "intro" | "regions"> | null | undefined, max = 220): string {
  if (!report) return "";
  const source = report.intro.trim() || report.regions.map((r) => r.summary).find((s) => s.trim() !== "") || "";
  return plainExcerpt(source, max);
}
