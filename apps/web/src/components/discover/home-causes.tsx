"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { CATEGORIES } from "@varada/sdk";
import { Button } from "@varada/ui/components/ui/button";
import { HandHeart, Search } from "@varada/ui/components/ui/icons";
import { agentHref } from "@/components/agent-common";
import { CategoryGrid } from "@/components/causes/category-grid";
import { CausesLeaderboardSection } from "@/components/causes/causes-leaderboard";
import { OrgNameSearch, OrgNamesStat } from "@/components/names";
import { useAppConfig, useDeps } from "@/components/providers";
import { errorText } from "@/components/use-tx";
import { causesQueryString, fetchCauseLeaderboard, leaderboardInUsd } from "@/lib/causes-client";
import { topCategories } from "@/lib/home";
import { useRel } from "./hooks";
import { HomeSection, SectionLink } from "./home-sections";

/** Categories in the home grid (two rows of three beside the leaderboard, three rows of two on phones) and leaderboard rows. */
const CATEGORY_COUNT = 6;
const LEADERS = 5;

/**
 * Charities and causes on the home page: the busiest cause categories (each a link into /causes/
 * filtered to it), the charities that have received the most, and the ways into the catalogue.
 * The category tiles are static (SDK), so they render even when the indexer is down; counts,
 * totals and the leaderboard fill in when it answers.
 */
export function HomeCauses({ ethUsd }: { ethUsd: number | null }) {
  const deps = useDeps();
  const { ensParentName } = useAppConfig();
  const rel = useRel();
  // Same key and function as the Causes page, so the summary is shared between them.
  const catalog = useQuery({ queryKey: ["catalog-summary"], queryFn: () => deps.indexer.catalog(), retry: false, staleTime: 300_000 });
  const board = useQuery({
    queryKey: ["cause-leaderboard", "top", LEADERS],
    queryFn: () => fetchCauseLeaderboard(deps.indexer, { limit: LEADERS }),
    retry: false,
    staleTime: 30_000,
  });
  // Coins donate in USDC or ETH: fold ETH into dollars with the live price before ranking anything.
  const page = useMemo(() => (board.data ? leaderboardInUsd(board.data, ethUsd) : board.data), [board.data, ethUsd]);
  const slugs = useMemo(() => topCategories(page?.byCategory, catalog.data?.categories, CATEGORY_COUNT), [page, catalog.data]);
  const causesHref = rel("causes/");
  const categoryHref = (slug: string) => `${causesHref}${causesQueryString({ q: "", categories: [slug], regions: [] })}`;
  const agentLink = (label: string) => agentHref(rel(""), label);

  return (
    <HomeSection
      id="causes"
      kicker="Charities and causes"
      title="Where the fees go"
      hint="Every coin picks causes at launch; its holders vote on the charities within them. Pick a cause to see its charities and the coins funding it."
      aside={<SectionLink href={causesHref}>All {CATEGORIES.length} causes</SectionLink>}
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-start">
        {/* Its own size container, so the grid's column count follows this column rather than the page. */}
        <div className="@container flex min-w-0 flex-col gap-3">
          <h3 className="m-0 font-display text-xl font-semibold">Causes</h3>
          {catalog.error ? (
            <p role="note" className="m-0 text-sm text-ink-soft">
              Charity counts are unavailable right now ({errorText(catalog.error) || "the indexer did not answer"}).
            </p>
          ) : null}
          <CategoryGrid slugs={slugs} hrefOf={categoryHref} counts={catalog.data?.categories} totals={page?.byCategory} agentHref={agentLink} />
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          {/* With rows, the leaderboard carries its own "Most given to" heading; the other states need one. */}
          {page && page.items.length > 0 ? null : <h3 className="m-0 font-display text-xl font-semibold">Most given to</h3>}
          <CausesLeaderboardSection
            rows={page?.items ?? []}
            loading={board.isLoading}
            error={board.error ? errorText(board.error) || "The indexer did not answer." : undefined}
            unavailable={board.data === null}
            hasMore={false}
            loadingMore={false}
            onMore={() => undefined}
            onRetry={() => void board.refetch()}
          />
          {page && page.items.length > 0 ? <SectionLink href={`${causesHref}#leaderboard`}>Full leaderboard</SectionLink> : null}
        </div>
      </div>

      <div className="flex flex-col gap-3 rounded-[28px] border border-line bg-paper-card p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h3 className="m-0 font-display text-xl font-semibold">Find a charity&apos;s name</h3>
            <p className="m-0 max-w-xl text-sm text-ink-soft">Every charity in the catalogue has its own ENS name under <span className="font-mono">org.{ensParentName}</span>. Search by name, label or EIN.</p>
          </div>
          <OrgNamesStat variant="card" tone="sand" />
        </div>
        <OrgNameSearch root={rel("")} headingLevel={4} label="Search charity names" />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline">
          <a href={`${causesHref}#catalogue`}>
            <Search aria-hidden="true" />
            Browse the charity catalogue
          </a>
        </Button>
        <Button asChild variant="cause">
          <a href={rel("donate/")}>
            <HandHeart aria-hidden="true" />
            Just donate
          </a>
        </Button>
      </div>
    </HomeSection>
  );
}
