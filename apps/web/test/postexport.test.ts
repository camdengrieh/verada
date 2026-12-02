import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { isWorkerRuntime, labelRedirect, NOT_FOUND_HTML, patchRuntime, relativizeHtml } from "../scripts/postexport.mjs";

describe("postexport", () => {
  it("rewrites /_next/ to depth-relative paths", () => {
    const html = '<script src="/_next/a.js"></script><link href="/_next/b.css">';
    expect(relativizeHtml(html, 0)).toBe('<script src="./_next/a.js"></script><link href="./_next/b.css">');
    expect(relativizeHtml(html, 1)).toContain('src="../_next/a.js"');
    expect(relativizeHtml('<a href="/causes/">', 1)).toBe('<a href="/causes/">');
    expect(relativizeHtml('<link rel="stylesheet" href="/assets/fonts/fonts.css">', 1)).toBe(
      '<link rel="stylesheet" href="../assets/fonts/fonts.css">',
    );
    expect(relativizeHtml('<link href="/assets/fonts/fraunces.woff2">', 0)).toContain('href="./assets/fonts/fraunces.woff2"');
  });

  it("derives the webpack public path from the runtime script URL", () => {
    const out = patchRuntime('x.p="/_next/",y');
    expect(out).toContain("document.currentScript");
    expect(out).not.toContain('.p="/_next/"');
  });

  it("derives a worker chunk's public path from the worker's own URL", () => {
    const src = 'importScripts(t.tu(t.p+t.u(r)));t.p="/_next/";';
    expect(isWorkerRuntime(src)).toBe(true);
    expect(isWorkerRuntime('x.p="/_next/",y')).toBe(false);
    const expr = /\.p=(\(function[\s\S]*\}\)\(\))/.exec(patchRuntime(src))![1]!;
    // A worker served from /bzz/<ref>/_next/static/chunks/: no document, self.location is the script.
    const path = new Function("self", "document", `return ${expr}`)({ location: { href: "https://gw.example/bzz/abc/_next/static/chunks/varada-ballot.1.js" } }, undefined);
    expect(path).toBe("/bzz/abc/_next/");
  });

  it("keeps the 404 page free of external assets", () => {
    expect(NOT_FOUND_HTML).not.toMatch(/src="|rel="stylesheet"/);
  });

  it("styles the 404 page inline (no unstyled default markup) without fetching anything", () => {
    expect(NOT_FOUND_HTML).toMatch(/<style>[\s\S]*min-height:44px[\s\S]*<\/style>/);
    expect(NOT_FOUND_HTML).not.toMatch(/url\(|@import/);
  });
});

const REF = "ab".repeat(32);

/** Runs the generated 404 page's inline script against a fake location; returns the redirect target. */
function run404(pathname: string): { replaced: string | null; home: string } {
  const script = /<script>([\s\S]*)<\/script>/.exec(NOT_FOUND_HTML)?.[1] ?? "";
  let replaced: string | null = null;
  const home = { href: "/" };
  const location = { pathname, replace: (u: string) => (replaced = u) };
  const document = { getElementById: () => home };
  new Function("location", "document", script)(location, document);
  return { replaced, home: home.href };
}

describe("404 plain-DNS label route", () => {
  it.each([
    ["/pepe", "./token/?label=pepe"],
    ["/pepe/", "../token/?label=pepe"],
    ["/Moon-Cat", "./token/?label=moon-cat"],
    [`/bzz/${REF}/pepe`, "./token/?label=pepe"],
    [`/bzz/${REF}/pepe/`, "../token/?label=pepe"],
  ])("%s redirects to %s", (path, target) => {
    expect(labelRedirect(path)).toBe(target);
    expect(run404(path).replaced).toBe(target);
  });

  it.each([
    "/",
    "/a/b",
    "/pepe/extra",
    "/ab",
    "/-pepe",
    "/pepe-",
    "/ab--cd",
    `/${"a".repeat(64)}`,
    "/pe_pe",
    "/launch",
    "/token",
    "/agent",
    "/agent/",
    `/bzz/${REF}/agent`,
    `/bzz/${REF}/`,
    `/bzz/${REF}/a/b`,
    "/%E0%A4%A",
  ])("%s shows the 404 page", (path) => {
    expect(labelRedirect(path)).toBeNull();
    expect(run404(path).replaced).toBeNull();
  });

  it("still points the home link at the bundle root", () => {
    expect(run404(`/bzz/${REF}/a/b`).home).toBe(`/bzz/${REF}/`);
    expect(run404("/a/b").home).toBe("/");
  });
});

describe("real routes are never label redirects", () => {
  const appDir = join(__dirname, "..", "src", "app");
  const top = readdirSync(appDir).filter(
    (n) => statSync(join(appDir, n)).isDirectory() && !/^[_@(]/.test(n) && !/^\[.+\]$/.test(n),
  );

  it("finds the top-level routes", () => {
    expect(top).toEqual(expect.arrayContaining(["agent", "causes", "governance", "launch", "token"]));
  });

  it.each(top)("/%s is left to its own page", (name) => {
    expect(labelRedirect(`/${name}`)).toBeNull();
    expect(labelRedirect(`/${name}/`)).toBeNull();
  });
});
