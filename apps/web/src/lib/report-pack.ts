import { agentByLabel, REGIONS, swarmGatewayUrl } from "@varada/sdk";
import type { AgentEvent, AgentPick, AgentRegionReport, AgentReport } from "./agents";
import type { AppConfig } from "./config";

/**
 * Curator reports published as a Swarm collection (`<label>/report.json`), shown on the agent pages
 * as a preview until the indexer serves a verified on-chain report. Everything in a pack is
 * untrusted data: it is parsed defensively and its picks are never marked verified.
 */
export type PreviewReport = Pick<AgentReport, "epoch" | "catalogVersion" | "title" | "intro" | "generatedAt" | "regions">;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const int = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function toEvent(v: unknown): AgentEvent | null {
  if (!isRecord(v) || !str(v.title)) return null;
  return { title: str(v.title), url: str(v.url), date: str(v.date), summary: str(v.summary) };
}

function toPick(v: unknown, rank: number): AgentPick | null {
  if (!isRecord(v) || !str(v.name)) return null;
  return {
    rank,
    orgId: str(v.orgId),
    catalogIndex: int(v.catalogIndex),
    name: str(v.name),
    score: Math.max(0, Math.min(100, int(v.score))),
    reasons: str(v.reasons),
    sources: arr(v.sources).filter((s): s is string => typeof s === "string"),
  };
}

function toRegion(v: unknown): AgentRegionReport | null {
  if (!isRecord(v)) return null;
  const slug = str(v.region);
  if (!REGIONS.some((r) => r.slug === slug)) return null;
  return {
    region: slug,
    regionBit: null,
    bucket: null,
    picksRoot: null,
    verified: false,
    weight: Math.max(0, Math.min(10_000, int(v.weight))),
    summary: str(v.summary),
    events: arr(v.events).map(toEvent).filter((e): e is AgentEvent => e !== null),
    picks: arr(v.picks).map((p, i) => toPick(p, i)).filter((p): p is AgentPick => p !== null),
    newsletter: str(v.newsletter),
  };
}

export function toPreviewReport(v: unknown): PreviewReport | null {
  if (!isRecord(v)) return null;
  const regions = arr(v.regions).map(toRegion).filter((r): r is AgentRegionReport => r !== null);
  if (regions.length === 0) return null;
  return {
    epoch: String(int(v.epoch)),
    catalogVersion: Math.max(1, int(v.catalogVersion, 1)),
    title: str(v.title),
    intro: str(v.intro),
    generatedAt: str(v.generatedAt),
    regions,
  };
}

/** The pack's report for a cause, or null when the pack or gateway is not configured or has none. */
export async function getPackReport(
  cfg: Pick<AppConfig, "reportsPackRef" | "swarmGatewayUrl">,
  label: string,
  fetchFn: Fetcher = fetch,
): Promise<PreviewReport | null> {
  const l = label.trim().toLowerCase();
  if (!cfg.reportsPackRef || !cfg.swarmGatewayUrl || !agentByLabel(l)) return null;
  const res = await fetchFn(swarmGatewayUrl(cfg.swarmGatewayUrl, cfg.reportsPackRef, `${l}/report.json`), { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`report pack answered ${res.status}`);
  return toPreviewReport(await res.json());
}
