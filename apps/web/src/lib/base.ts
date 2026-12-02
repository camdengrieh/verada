/**
 * Locate the directory the site is served from, so relative URLs work under
 * /bzz/<hash>/, on a bzz subdomain and at the root of an ENS gateway alike.
 * Top-level routes are exactly one directory deep, so strip a known route. Every top-level
 * directory under src/app (except agent/, below) must be listed: on an unlisted route the page's own
 * directory is taken for the site root, so config.json and assets are fetched from the wrong place
 * (test/base.test.ts checks the list against src/app).
 */
export const ROUTES = ["launch", "donate", "causes", "governance", "token", "design", "dev-wallet", "404"] as const;

/** `agent/`, `agent/<label>/` and `agent/<label>/<region>/` are one to three directories deep. */
const AGENT_PATH = /^(.*\/)agent(?:\/[^/]+){0,2}\/?(?:index\.html)?$/;

export function siteBaseFromPath(pathname: string): string {
  const m = pathname.match(new RegExp(`^(.*/)(?:${ROUTES.join("|")})/?(?:index\\.html)?$`)) ?? pathname.match(AGENT_PATH);
  if (m) return m[1] ?? "/";
  if (/\/bzz\/[^/]+$/.test(pathname)) return `${pathname}/`;
  return pathname.replace(/[^/]*$/, "") || "/";
}

export function siteBase(): string {
  if (typeof window === "undefined") return "./";
  return siteBaseFromPath(window.location.pathname);
}
