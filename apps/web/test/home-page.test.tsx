import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentReports } from "@/components/discover/agent-reports";
import { FeaturedCoins } from "@/components/discover/featured-coins";
import { HomeCauses } from "@/components/discover/home-causes";
import { SectionBoundary } from "@/components/discover/home-sections";
import type { AgentReport, AgentSummary } from "@/lib/agents";
import type { DiscoverToken } from "@/lib/discover-client";
import { featuredCoins, latestReporters, plainExcerpt, reportSummary, reportTopPicks, reportVerified, topCategories } from "@/lib/home";
import { IndexerClient } from "@/lib/indexer";

const fetchMock = vi.fn();
vi.mock("@/components/providers", () => ({
  useDeps: () => ({ indexer: new IndexerClient(["https://idx.example"], { fetchImpl: fetchMock as unknown as typeof fetch }), chain: () => { throw new Error("unused"); } }),
  useAppConfig: () => ({ ensParentName: "varada.eth" }),
}));

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

const token = (i: number, over: Partial<DiscoverToken> = {}): DiscoverToken => ({
  address: `0x${i.toString(16).padStart(40, "0")}`,
  name: `Coin ${i}`,
  symbol: `C${i}`,
  label: `c${i}`,
  logoRef: null,
  createdAt: 1_700_000_000 + i,
  feeBps: null,
  focus: null,
  raised: 0n,
  donationAsset: "usdc",
  mode: { kind: "weekly" },
  market: null,
  ...over,
});

const market = (trades24h: number) => ({
  quote: null,
  quoteDecimals: null,
  price: null,
  change24h: null,
  volume24hQuote: 0n,
  trades24h,
  buys24h: 0,
  sells24h: 0,
  tradesTotal: trades24h,
  lastTradeAt: null,
  quoteInPool: 0n,
  holders: null,
  supply: null,
});

const agent = (label: string, categoryBit: number, epoch: string | null): AgentSummary => ({
  categoryBit,
  category: null,
  name: label,
  label,
  ensName: "",
  agentId: "1",
  signer: "",
  vault: "",
  active: true,
  description: "",
  walletLinked: false,
  totals: null,
  latest: epoch === null ? null : { epoch, reportRef: "0x", catalogVersion: 1 },
});

const pick = (orgId: string, name: string, score: number, rank = 0) => ({ rank, orgId, catalogIndex: 0, name, score, reasons: "", sources: [] });

describe("featuredCoins", () => {
  it("ranks by dollars raised (ETH at the live price), then by trades, and skips coins with neither", () => {
    const page = {
      source: "market" as const,
      items: [
        token(1, { raised: 5_000_000n }), // $5 in USDC
        token(2, { raised: 10n ** 16n, donationAsset: "eth" }), // 0.01 ETH = $30 at $3000
        token(3, { market: market(40) }),
        token(4, { market: market(0) }),
        token(5, { market: market(90) }),
      ],
    };
    expect(featuredCoins(page, 3000, 4).map((t) => t.name)).toEqual(["Coin 2", "Coin 1", "Coin 5", "Coin 3"]);
    expect(featuredCoins(page, 3000, 2)).toHaveLength(2);
  });
  it("features nothing without market data", () => {
    expect(featuredCoins({ source: "basic", items: [token(1, { raised: 1n })] }, null)).toEqual([]);
    expect(featuredCoins(undefined, null)).toEqual([]);
  });
});

describe("topCategories", () => {
  it("puts the most given first, then the most charities, then catalogue order", () => {
    const slugs = topCategories([{ slug: "hunger", donated: 9n }, { slug: "education", donated: 20n }], [{ slug: "homelessness", orgs: 50 }], 4);
    expect(slugs).toEqual(["education", "hunger", "homelessness", "disaster-relief"]);
  });
  it("falls back to catalogue order with no data", () => {
    expect(topCategories(undefined, undefined, 2)).toEqual(["disaster-relief", "homelessness"]);
  });
});

describe("curator report helpers", () => {
  it("picks the agents with the newest reports", () => {
    const list = [agent("hunger", 2, "4"), agent("homeless", 1, "6"), agent("disaster", 0, "6"), agent("water", 9, null)];
    expect(latestReporters(list, 3).map((a) => a.label)).toEqual(["disaster", "homeless", "hunger"]);
    expect(latestReporters(undefined)).toEqual([]);
  });
  it("takes each charity's best score across regions", () => {
    const report = {
      regions: [
        { picks: [pick("0xa", "A", 70), pick("0xb", "B", 60)], verified: true },
        { picks: [pick("0xA", "A", 95), pick("0xc", "C", 80)], verified: false },
      ],
    } as unknown as AgentReport;
    expect(reportTopPicks(report, 3).map((p) => [p.name, p.score])).toEqual([
      ["A", 95],
      ["C", 80],
      ["B", 60],
    ]);
    expect(reportVerified(report)).toBe(false);
    expect(reportVerified({ regions: [] })).toBeUndefined();
  });
  it("turns markdown into a short plain excerpt", () => {
    expect(plainExcerpt("## Floods\n\n**Kenya** is [badly hit](https://x.example) this week.")).toBe("Floods Kenya is badly hit this week.");
    const long = plainExcerpt("word ".repeat(100), 30);
    expect(long.length).toBeLessThanOrEqual(31);
    expect(long.endsWith("…")).toBe(true);
    expect(reportSummary({ intro: " ", regions: [{ summary: "Region news." }] } as unknown as AgentReport)).toBe("Region news.");
  });
});

/* ---------- sections against a mocked indexer ---------- */

type Routes = Record<string, () => ReturnType<typeof json>>;

const ROUTES: Routes = {
  "/api/catalog": () => json({ root: "0x1", orgs: 30, entries: 60, categories: [{ slug: "hunger", label: "Hunger", bit: 2, orgs: 30 }], regions: [] }),
  "/api/causes/leaderboard": () =>
    json({
      totals: { causes: 1, donations: 2, donated: "9000000" },
      items: [{ rank: 1, causeId: "0xca1", donated: "9000000", donations: 2, tokens: 1, org: { orgId: "0x1", name: "Food Bank", ein: null, country: null, categories: ["hunger"], regions: [] } }],
      byCategory: [{ slug: "hunger", donated: "9000000", donations: 2, causes: 1 }],
      nextCursor: null,
    }),
  "/api/agents": () =>
    json({ items: [{ label: "hunger", categoryBit: 2, active: true, agentId: "7", latest: { epoch: "5", reportRef: "0x", catalogVersion: 1 } }, { label: "water", categoryBit: 9, latest: null }] }),
  "/api/agents/hunger/reports/5": () =>
    json({
      epoch: "5",
      agent: { label: "hunger", categoryBit: 2 },
      title: "Famine warnings in the Horn of Africa",
      intro: "**Rains failed** again this season.",
      regions: [{ region: "africa", verified: true, picks: [{ orgId: "0x1", name: "Food Bank", score: 91 }] }],
    }),
  "/api/discover": () =>
    json({
      items: [
        { address: "0x00000000000000000000000000000000000000a1", name: "Soup Coin", symbol: "SOUP", label: "soup", raised: "5000000", mode: { kind: "weekly" } },
        { address: "0x00000000000000000000000000000000000000a2", name: "Quiet Coin", symbol: "QUIET", label: "quiet", raised: "0", mode: { kind: "weekly" } },
      ],
      nextCursor: null,
      total: 2,
    }),
};

let routes: Routes = ROUTES;

const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
const ctx = { parent: "varada.eth", assets: [], logo: () => undefined, ethUsd: 3000 };

beforeEach(() => {
  routes = ROUTES;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => (routes[new URL(url).pathname] ?? (() => json({}, 404)))());
  window.history.replaceState(null, "", "/");
});

describe("home sections", () => {
  it("shows cause categories linking into /causes/, and the top-receiving charities", async () => {
    wrap(<HomeCauses ethUsd={3000} />);
    const section = screen.getByRole("region", { name: "Where the fees go" });
    const grid = within(section).getByRole("list", { name: "Cause categories" });
    expect(within(grid).getAllByRole("listitem")).toHaveLength(6);
    await waitFor(() => expect(within(grid).getAllByRole("link")[0]).toHaveAccessibleName(/^Hunger & famine/));
    expect(within(grid).getAllByRole("link")[0]).toHaveAttribute("href", "/causes/?category=hunger");
    expect(await within(section).findByText("Food Bank")).toBeInTheDocument();
    expect(within(section).getByRole("link", { name: /All 21 causes/ })).toHaveAttribute("href", "/causes/");
  });

  it("shows the newest curator report with its headline and top picks, linked to the agent page", async () => {
    wrap(<AgentReports />);
    const card = await screen.findByRole("article", { name: "Famine warnings in the Horn of Africa" });
    expect(within(card).getByText("Rains failed again this season.")).toBeInTheDocument();
    expect(within(card).getByText(/Food Bank/)).toBeInTheDocument();
    expect(within(card).getByText("Picks verified on chain")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: /Read the report/ })).toHaveAttribute("href", "/agent/hunger/");
    // The agent with no report yet is not listed.
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("features coins that have raised, and says so when none have", async () => {
    wrap(<FeaturedCoins ctx={ctx} />);
    const list = await screen.findByRole("list", { name: "Featured coins" });
    expect(within(list).getByText("Soup Coin")).toBeInTheDocument();
    expect(within(list).queryByText("Quiet Coin")).not.toBeInTheDocument();
  });

  it("keeps the other sections up when one data source fails", async () => {
    routes = { ...ROUTES, "/api/agents": () => json({ error: "boom" }, 500), "/api/discover": () => json({ error: "boom" }, 500) };
    wrap(
      <>
        <FeaturedCoins ctx={ctx} />
        <HomeCauses ethUsd={null} />
        <AgentReports />
      </>,
    );
    expect(await screen.findByText("Could not load the curator reports")).toBeInTheDocument();
    expect(await screen.findByText("Could not load featured coins")).toBeInTheDocument();
    expect(await screen.findByText("Food Bank")).toBeInTheDocument();
  });

  it("shows empty states when nothing has been published or raised", async () => {
    routes = { ...ROUTES, "/api/agents": () => json({ items: [] }), "/api/discover": () => json({ items: [], nextCursor: null, total: 0 }) };
    wrap(
      <>
        <FeaturedCoins ctx={ctx} />
        <AgentReports />
      </>,
    );
    expect(await screen.findByText("No reports yet")).toBeInTheDocument();
    expect(await screen.findByText("Nothing to feature yet")).toBeInTheDocument();
  });

  it("contains a section that throws while rendering", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Boom = () => {
      throw new Error("bad data");
    };
    render(
      <>
        <SectionBoundary name="Curator reports">
          <Boom />
        </SectionBoundary>
        <p>still here</p>
      </>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Curator reports could not be shown");
    expect(screen.getByText("still here")).toBeInTheDocument();
    spy.mockRestore();
  });
});
