"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { EmptyState } from "@varada/ui/components/data/empty-state";
import { Button } from "@varada/ui/components/ui/button";
import { CircleAlert, Sparkles } from "@varada/ui/components/ui/icons";
import { Skeleton } from "@varada/ui/components/ui/skeleton";
import { TokenCard } from "@varada/ui/components/varada/token-card";
import { useDeps } from "@/components/providers";
import { errorText } from "@/components/use-tx";
import { maxRaisedOf, toCardToken, tokenPath, type CardContext } from "@/lib/discover";
import { fetchDiscover } from "@/lib/discover-client";
import { featuredCoins } from "@/lib/home";
import { useRel } from "./hooks";
import { HomeSection, SectionLink } from "./home-sections";

/** How many coins the strip shows, and how many of the top raisers it ranks them from. */
const SHOWN = 4;
const POOL = 24;

// Phones: a swipeable row (each card most of the screen wide); from `sm` a grid.
const STRIP = "m-0 flex list-none snap-x snap-mandatory gap-4 overflow-x-auto p-0 pb-2 sm:grid sm:grid-cols-2 sm:overflow-visible sm:pb-0 xl:grid-cols-4";
const ITEM = "w-[85%] min-w-0 shrink-0 snap-start sm:w-auto";

/**
 * A short strip of featured coins: the ones that have given the most to charity, then the busiest
 * (see `featuredCoins`). Reads `/api/discover` directly, without the chain fallback the main list
 * has, so an unreachable indexer shows an error here rather than an unranked list.
 */
export function FeaturedCoins({ ctx }: { ctx: Omit<CardContext, "maxRaised"> }) {
  const deps = useDeps();
  const rel = useRel();
  const page = useQuery({
    queryKey: ["featured-coins", POOL],
    queryFn: () => fetchDiscover(deps.indexer, { sort: "raised", limit: POOL }),
    retry: false,
    staleTime: 60_000,
  });
  const coins = useMemo(() => featuredCoins(page.data, ctx.ethUsd, SHOWN), [page.data, ctx.ethUsd]);
  const full: CardContext = useMemo(() => ({ ...ctx, maxRaised: maxRaisedOf(coins, ctx.ethUsd) }), [ctx, coins]);

  const body = (() => {
    if (page.isLoading) {
      return (
        <div aria-busy="true">
          <p className="sr-only" role="status">
            Loading featured coins
          </p>
          <div className={STRIP}>
            {Array.from({ length: SHOWN }, (_, i) => (
              <Skeleton key={i} className={`${ITEM} h-[27rem] rounded-[24px]`} />
            ))}
          </div>
        </div>
      );
    }
    if (page.error) {
      return (
        <EmptyState
          size="compact"
          role="alert"
          icon={<CircleAlert />}
          title="Could not load featured coins"
          body={errorText(page.error) || "The indexer did not answer."}
          action={
            <Button variant="outline" size="sm" onClick={() => void page.refetch()}>
              Try again
            </Button>
          }
        />
      );
    }
    if (coins.length === 0) {
      return (
        <EmptyState
          size="compact"
          icon={<Sparkles />}
          title="Nothing to feature yet"
          body="Coins appear here once they have given to charity or traded in the last day."
          action={<SectionLink href={rel("launch/")}>Launch a coin</SectionLink>}
        />
      );
    }
    return (
      <ul className={STRIP} aria-label="Featured coins">
        {coins.map((t, i) => (
          <li key={t.address} className={ITEM}>
            <TokenCard
              token={toCardToken(t, full)}
              href={rel(tokenPath(t.address))}
              onBuy={() => {
                window.location.href = rel(tokenPath(t.address));
              }}
              priority={i < 2}
            />
          </li>
        ))}
      </ul>
    );
  })();

  return (
    <HomeSection
      id="featured"
      kicker="Featured"
      title="Coins giving the most"
      hint="Ranked by what each coin has given to charity, then by trades in the last 24 hours."
      aside={<SectionLink href="#coins">Every coin</SectionLink>}
    >
      {body}
    </HomeSection>
  );
}
