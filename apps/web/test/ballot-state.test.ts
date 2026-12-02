import { describe, expect, it } from "vitest";
import { ballotBadge, ballotStateOf } from "@/lib/ballot-state";
import { causeLabel, shortCauseId } from "@/lib/cause-label";
import { toDiscoverToken } from "@/lib/discover-client";
import { toCardToken, type CardContext } from "@/lib/discover";
import { optionName } from "@/lib/governance";
import { quoteAssetsFromRows } from "@/lib/quote-assets";

describe("ballotStateOf", () => {
  const t = { votingOpensAt: 1_800, end: 2_700 };
  it("is openable until someone prepares the ballot", () => {
    expect(ballotStateOf({ ...t }, 100)).toBe("openable");
    expect(ballotStateOf({ ...t, prepared: false, opened: false }, 2_000)).toBe("openable");
  });
  it("is open in the trading phase and voting from votingOpensAt", () => {
    expect(ballotStateOf({ ...t, prepared: true, opened: true }, 1_799)).toBe("open");
    expect(ballotStateOf({ ...t, prepared: true, opened: true }, 1_800)).toBe("voting");
  });
  it("has no ballot when prepared without a poll, and nothing once the epoch ended", () => {
    expect(ballotStateOf({ ...t, prepared: true, opened: false }, 100)).toBe("no_ballot");
    expect(ballotStateOf({ ...t }, 2_700)).toBeNull();
  });
  it("labels the states worth a badge", () => {
    expect(ballotBadge("openable")).toMatchObject({ label: "Ballot ready to open" });
    expect(ballotBadge("open")).toMatchObject({ label: "Ballot open" });
    expect(ballotBadge("voting")).toMatchObject({ label: "Voting now", dot: true });
    expect(ballotBadge("no_ballot")).toBeNull();
    expect(ballotBadge(null)).toBeNull();
  });
});

describe("discover ballot", () => {
  const base = { address: "0x00000000000000000000000000000000000000a1", name: "Mudra", symbol: "MUDRA", raised: "0", mode: { kind: "weekly" } };
  const ctx: CardContext = { parent: "varada.eth", assets: quoteAssetsFromRows([], () => undefined), logo: () => undefined, maxRaised: 0n };
  it("parses the indexer's ballot of a weekly token and badges the card", () => {
    const t = toDiscoverToken({ ...base, ballot: { epoch: "2730", state: "openable", votingOpensAt: "1794166200", endsAt: "1794167100" } })!;
    expect(t.ballot).toEqual({ epoch: 2730, state: "openable", votingOpensAt: 1794166200, endsAt: 1794167100 });
    expect(toCardToken(t, ctx).status).toMatchObject({ label: "Ballot ready to open" });
    const voting = toDiscoverToken({ ...base, ballot: { epoch: 1, state: "voting", votingOpensAt: 0, endsAt: 9 } })!;
    expect(toCardToken(voting, ctx).status).toMatchObject({ label: "Voting now" });
  });
  it("ignores a missing or unknown ballot and live tokens", () => {
    expect(toDiscoverToken(base)!.ballot).toBeNull();
    expect(toDiscoverToken({ ...base, ballot: { epoch: 1, state: "weird" } })!.ballot).toBeNull();
    expect(toDiscoverToken({ ...base, mode: { kind: "live", period: 0, periodSeconds: 3600 }, ballot: { epoch: 1, state: "voting" } })!.ballot).toBeNull();
    expect(toCardToken(toDiscoverToken(base)!, ctx).status).toBeUndefined();
  });
});

describe("causeLabel", () => {
  // SheFi's live cause: the registry knows only the id, the catalogue has the charity.
  const id = "0x8f95da6f7ff0575934ac5b767d2b93188f0049dae3d1e348965c80dcc476be72";
  const causes = new Map([[id, { name: id }]]);
  const catalog = new Map([[id, { name: "Wikimedia Foundation, Inc.", label: "wikimedia-foundation-inc" }]]);
  it("prefers the charity's name over a registry name that is only the id", () => {
    expect(causeLabel(id, { causes, catalog })).toBe("Wikimedia Foundation, Inc.");
    expect(causeLabel(id.toUpperCase().replace("0X", "0x"), { causes, catalog })).toBe("Wikimedia Foundation, Inc.");
    expect(optionName(id, { causes, orgs: catalog as never })).toBe("Wikimedia Foundation, Inc.");
  });
  it("falls back to the ENS name, then a short id", () => {
    expect(causeLabel(id, { causes, catalog: new Map([[id, { name: "", label: "wikimedia-foundation-inc" }]]), ensParent: "varada.eth" })).toBe("wikimedia-foundation-inc.org.varada.eth");
    expect(causeLabel(id, { causes })).toBe("0x8f95da…be72");
    expect(causeLabel(id, {})).toBe(shortCauseId(id));
  });
  it("keeps a real registry name", () => {
    expect(causeLabel(id, { causes: new Map([[id, { name: "GiveDirectly" }]]) })).toBe("GiveDirectly");
  });
});
