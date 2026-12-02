"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { EmptyState } from "@varada/ui/components/data/empty-state";
import { Button } from "@varada/ui/components/ui/button";
import { ArrowUpRight, CircleAlert } from "@varada/ui/components/ui/icons";

/** A home page section: kicker, heading, an optional hint and a link on the right. */
export function HomeSection({
  id,
  kicker,
  title,
  hint,
  aside,
  children,
}: {
  id: string;
  kicker: string;
  title: string;
  hint?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex scroll-mt-24 flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="kicker">{kicker}</span>
          <h2 id={`${id}-title`} className="m-0 font-display text-3xl font-semibold">
            {title}
          </h2>
          {hint ? <p className="m-0 text-sm text-ink-soft">{hint}</p> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** "See all" style link for a section header. `href` is already relative. */
export function SectionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-primary underline-offset-4 hover:underline">
      {children}
      <ArrowUpRight aria-hidden="true" className="size-4" />
    </a>
  );
}

/**
 * Keeps one home page section from taking the page down: a render error in it shows a compact
 * notice with a retry, and every other section keeps rendering.
 */
export class SectionBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`Home section "${this.props.name}" failed`, error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <EmptyState
        size="compact"
        role="alert"
        icon={<CircleAlert />}
        title={`${this.props.name} could not be shown`}
        body="The rest of the page still works."
        action={
          <Button variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>
            Try again
          </Button>
        }
      />
    );
  }
}
