"use client";

import { useSelectedLayoutSegments } from "next/navigation";
import type { ReactNode } from "react";
import { useSiteRoot } from "@/lib/site-root";

/**
 * Relative path from a page to the site root: "./" at the root, then one "../" per URL directory
 * (trailingSlash, so `/agent/hunger/africa/` is three deep). `segments` are the selected layout
 * segments below the root layout; route groups `(name)` and internal keys such as `__PAGE__` are not
 * URL directories and are skipped.
 */
export function relativeRoot(segments: readonly string[] | null | undefined): string {
  const depth = (segments ?? []).filter((s) => s !== "" && !s.startsWith("(") && !s.startsWith("__")).length;
  return depth === 0 ? "./" : "../".repeat(depth);
}

/**
 * Relative link builder for the current page, at any depth. Below the app shell the site root comes
 * from its SiteRootContext: a page component sees no layout segments of its own, so the segments
 * alone would give "./" on every page (`./launch/` from /causes/ is /causes/launch/).
 */
export function useRel(): (path: string) => string {
  const segments = useSelectedLayoutSegments();
  const prefix = useSiteRoot() ?? relativeRoot(segments);
  return (path) => `${prefix}${path.replace(/^\//, "")}`;
}

/** Plain anchor with a relative href: works under /bzz/<hash>/, bzz subdomains and ENS gateways. */
export function AppLink({ to, children }: { to: string; children: ReactNode }) {
  const rel = useRel();
  return <a href={rel(to)}>{children}</a>;
}

export const NAV_ITEMS = [
  { to: "", label: "Tokens" },
  { to: "donate/", label: "Donate" },
  { to: "launch/", label: "Launch" },
  { to: "causes/", label: "Causes" },
  { to: "governance/", label: "Governance" },
  { to: "agent/", label: "Agents" },
] as const;

/** Plain relative-link nav; the app shell renders the styled header and tab bar from NAV_ITEMS. */
export function Nav() {
  return (
    <nav>
      {NAV_ITEMS.map((n) => (
        <AppLink key={n.to} to={n.to}>
          {n.label}
        </AppLink>
      ))}
    </nav>
  );
}
