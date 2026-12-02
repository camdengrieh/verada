"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import { agentName } from "@varada/sdk";
import { EmptyState } from "@varada/ui/components/data/empty-state";
import { Badge } from "@varada/ui/components/ui/badge";
import { Button } from "@varada/ui/components/ui/button";
import { Divider } from "@varada/ui/components/ui/divider";
import { Check, CircleAlert, Sparkles } from "@varada/ui/components/ui/icons";
import { Skeleton } from "@varada/ui/components/ui/skeleton";
import { CauseIcon } from "@varada/ui/components/varada/cause-icon";
import { agentCause, agentHref, agentsIndexHref } from "@/components/agent-common";
import { useAppConfig, useDeps } from "@/components/providers";
import { errorText } from "@/components/use-tx";
import { getAgentReport, listAgents, type AgentReport, type AgentSummary } from "@/lib/agents";
import { latestReporters, reportSummary, reportTopPicks, reportVerified } from "@/lib/home";
import { useRel } from "./hooks";
import { HomeSection, SectionLink } from "./home-sections";

/** How many of the newest reports the section shows. */
const SHOWN = 3;

const GRID = "m-0 grid list-none grid-cols-1 gap-4 p-0 md:grid-cols-2 xl:grid-cols-3";

/**
 * "From the curator agents": the newest weekly reports (the agents' newsletter) with each one's
 * headline, a short summary and its top picks, linking to the agent's page for the full report.
 * Reads `/api/agents` for who published last, then each report from
 * `/api/agents/:label/reports/:epoch` (the same queries the agent page makes, so they are cached
 * for it). Report text is LLM-written from untrusted news and is only ever rendered as text.
 */
export function AgentReports() {
  const deps = useDeps();
  const rel = useRel();
  const root = rel("");
  // Same key and function as the agents index and the Causes page.
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => listAgents(deps.indexer), retry: false, staleTime: 300_000 });
  const newest = latestReporters(agents.data, SHOWN);
  const reports = useQueries({
    queries: newest.map((a) => ({
      queryKey: ["agent-report", a.label, a.latest!.epoch],
      queryFn: () => getAgentReport(deps.indexer, a.label, a.latest!.epoch),
      retry: false,
      staleTime: 300_000,
    })),
  });

  const body = (() => {
    if (agents.isLoading) {
      return (
        <div aria-busy="true">
          <p className="sr-only" role="status">
            Loading the latest reports
          </p>
          <div className={GRID}>
            {Array.from({ length: SHOWN }, (_, i) => (
              <Skeleton key={i} className="h-72 rounded-[24px]" />
            ))}
          </div>
        </div>
      );
    }
    if (agents.error) {
      return (
        <EmptyState
          size="compact"
          role="alert"
          icon={<CircleAlert />}
          title="Could not load the curator reports"
          body={errorText(agents.error) || "The indexer did not answer."}
          action={
            <Button variant="outline" size="sm" onClick={() => void agents.refetch()}>
              Try again
            </Button>
          }
        />
      );
    }
    if (newest.length === 0) {
      return (
        <EmptyState
          size="compact"
          icon={<Sparkles />}
          title="No reports yet"
          body="Each cause's curator agent publishes a report with its charity picks every epoch. The first ones appear here."
          action={<SectionLink href={agentsIndexHref(root)}>Meet the agents</SectionLink>}
        />
      );
    }
    return (
      <ul className={GRID} aria-label="Latest curator reports">
        {newest.map((a, i) => {
          const q = reports[i];
          return (
            <li key={a.label} className="min-w-0">
              <ReportCard agent={a} report={q?.data ?? null} loading={Boolean(q?.isLoading)} failed={Boolean(q?.error)} href={agentHref(root, a.label)} />
            </li>
          );
        })}
      </ul>
    );
  })();

  return (
    <HomeSection
      id="agents"
      kicker="Curator agents"
      title="From the curator agents"
      hint="Every cause has an agent that reads the news for it, ranks charities for the next ballots and publishes its picks on chain with a report."
      aside={<SectionLink href={agentsIndexHref(root)}>All curator agents</SectionLink>}
    >
      {body}
    </HomeSection>
  );
}

/** One agent's newest report: who wrote it, the headline, a summary and its top picks. */
export function ReportCard({ agent, report, loading, failed, href }: { agent: AgentSummary; report: AgentReport | null; loading: boolean; failed: boolean; href: string }) {
  const config = useAppConfig();
  const ens = agent.ensName || agentName(agent.label, config.ensParentName);
  const epoch = report?.epoch ?? agent.latest?.epoch;
  const summary = reportSummary(report);
  const picks = reportTopPicks(report, 3);
  const verified = reportVerified(report);
  const titleId = `report-${agent.label}`;
  return (
    <article aria-labelledby={titleId} className="flex h-full flex-col gap-3 rounded-[24px] border border-line bg-card p-4">
      <div className="flex items-center gap-3">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-sage-tint">
          <CauseIcon cause={agentCause(agent.label)} size={40} decorative />
        </span>
        <div className="min-w-0 flex-1">
          <p className="kicker m-0 truncate">{agent.name}</p>
          <p className="m-0 truncate text-[13px] text-ink-muted">
            {epoch ? <span className="num">Epoch {epoch} · </span> : null}
            {ens}
          </p>
        </div>
      </div>
      <h3 id={titleId} className="m-0 font-display text-lg font-semibold leading-snug [overflow-wrap:anywhere]">
        {report?.title || `${agent.name} report`}
      </h3>
      {loading ? (
        <div role="status" aria-label={`Loading the ${agent.name} report`} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : failed ? (
        <p role="alert" className="m-0 text-sm text-ink-soft">
          The report could not be loaded. It is still on the agent&apos;s page.
        </p>
      ) : !report ? (
        <p className="m-0 text-sm text-ink-soft">This report is not available from the indexer yet.</p>
      ) : (
        <>
          {summary ? <p className="m-0 text-sm leading-relaxed text-ink-soft">{summary}</p> : null}
          {picks.length > 0 ? (
            <>
              <Divider variant="dashed" label="Top picks" />
              <ol className="m-0 flex flex-col gap-1 pl-5 text-sm">
                {picks.map((p) => (
                  <li key={p.orgId} className="[overflow-wrap:anywhere]">
                    {p.name} · <span className="num">{p.score}/100</span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {verified ? (
            <Badge tone="cause" shape="pill" className="self-start">
              <Check aria-hidden="true" className="size-3.5" />
              Picks verified on chain
            </Badge>
          ) : null}
        </>
      )}
      <a href={href} className="mt-auto inline-flex min-h-11 items-center self-start text-sm font-semibold text-primary underline-offset-4 hover:underline">
        Read the report
        <span className="sr-only"> from the {agent.name} agent</span>
      </a>
    </article>
  );
}
