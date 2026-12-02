"use client";

import { useAppConfig } from "@/components/providers";

/**
 * Banner above the header, from config.json `siteNotice` (or NEXT_PUBLIC_SITE_NOTICE at build time).
 * Renders nothing when no notice is set, so a normal release is unchanged.
 */
export function SiteNotice() {
  const { siteNotice } = useAppConfig();
  if (!siteNotice) return null;
  return (
    <div role="status" className="border-b border-line-strong bg-ochre-tint px-4 py-2 text-center text-sm text-ink md:px-8">
      {siteNotice}
    </div>
  );
}
