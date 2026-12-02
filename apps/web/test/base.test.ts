import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROUTES, siteBaseFromPath } from "@/lib/base";
import { loadRuntimeConfig } from "@/lib/config";
import { readTokenAddress } from "@/lib/token-address";

describe("siteBaseFromPath", () => {
  it.each([
    ["/", "/"],
    ["/index.html", "/"],
    ["/launch/", "/"],
    ["/token/", "/"],
    ["/donate/", "/"],
    ["/donate/index.html", "/"],
    ["/bzz/abc123/donate/", "/bzz/abc123/"],
    ["/bzz/abc123/", "/bzz/abc123/"],
    ["/bzz/abc123", "/bzz/abc123/"],
    ["/bzz/abc123/causes/", "/bzz/abc123/"],
    ["/bzz/abc123/token/index.html", "/bzz/abc123/"],
    ["/agent/", "/"],
    ["/agent/homeless/", "/"],
    ["/agent/homeless/africa/", "/"],
    ["/bzz/abc123/agent/homeless/africa/", "/bzz/abc123/"],
    ["/bzz/abc123/agent/homeless/index.html", "/bzz/abc123/"],
  ])("%s -> %s", (path, base) => expect(siteBaseFromPath(path)).toBe(base));

  it("knows every top-level route directory in src/app", () => {
    // An unlisted route resolves the base to its own directory, so /donate/ fetched
    // /donate/config.json, fell back to build defaults with no indexer and crashed the page.
    const app = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "app");
    const dirs = (d: string): string[] => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    const routes = dirs(app).flatMap((n) => (n.startsWith("(") ? dirs(join(app, n)) : [n])).filter((n) => n !== "agent");
    expect(routes.length).toBeGreaterThan(4);
    for (const r of routes) expect(ROUTES, r).toContain(r);
  });

  it("loads config.json from the site root on the donate page", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return { ok: true, json: async () => ({ indexerUrls: ["https://idx.example"] }) };
    }) as unknown as typeof fetch;
    const config = await loadRuntimeConfig(fetchImpl, siteBaseFromPath("/bzz/abc123/donate/"));
    expect(urls).toEqual(["/bzz/abc123/config.json"]);
    expect(config.indexerUrls).toEqual(["https://idx.example"]);
  });
});

describe("readTokenAddress", () => {
  const a = "0x00000000000000000000000000000000000000aa";
  it("reads query then hash and rejects junk", () => {
    expect(readTokenAddress(`?address=${a}`, "")).toBe(a);
    expect(readTokenAddress("", `#${a}`)).toBe(a);
    expect(readTokenAddress("?address=nope", "")).toBeNull();
    expect(readTokenAddress("", "")).toBeNull();
  });
});
