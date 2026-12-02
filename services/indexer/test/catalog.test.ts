import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCatalog, CATALOG_FILES, verifyEntryProof, writeCatalog, type BuiltCatalog, type HarvestedOrg } from "@varada/cause-catalog";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityBus } from "../src/api/bus";
import { catalogRetryDelay, catalogStoreOf, createCatalogStore } from "../src/api/catalog";
import { readApiConfig } from "../src/api/config";
import { createApi } from "../src/api/routes";
import { fixtureRepo } from "./api.fixtures";

const org = (i: number, over: Partial<HarvestedOrg> = {}): HarvestedOrg => ({
  id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
  ein: String(400000000 + i),
  name: `Org ${i}`,
  description: null,
  nteeCode: "K31",
  country: "USA",
  state: "NY",
  isCompliant: true,
  claimed: false,
  donationsReceived: 0,
  mainnetAddress: "0x000000000000000000000000000000000000beef",
  ...over,
});

const { catalog } = buildCatalog([
  org(1, { name: "Nairobi Feeding Program", nteeCode: "Z00", country: "KEN", description: "feeding program for children" }),
  org(2, { name: "City Food Bank" }),
  org(3, { name: "Rhino Rescue", nteeCode: "D31", country: "ZAF" }),
  org(4, { name: "Shelter House", nteeCode: "L41" }),
]);

const mkApp = (store = catalogStoreOf(catalog)) => {
  const config = readApiConfig({});
  const repo = fixtureRepo();
  const bus = new ActivityBus(() => repo.listActivity({ limit: 100 }), 10_000);
  return createApi({ repo, search: { search: async () => [] }, config, bus, catalog: store });
};
const json = async (app: ReturnType<typeof createApi>, path: string) => {
  const r = await app.request(path);
  return { status: r.status, body: await r.json() };
};

describe("catalogue API", () => {
  it("summarises the catalogue with per-category and per-region counts", async () => {
    const { status, body } = await json(mkApp(), "/api/catalog");
    expect(status).toBe(200);
    expect(body.root).toBe(catalog.meta.root);
    expect(body.orgs).toBe(4);
    expect(body.categories.find((c: any) => c.slug === "hunger").orgs).toBe(2);
    expect(body.regions.find((r: any) => r.slug === "africa").orgs).toBe(2);
  });

  it("searches by name, category and region with paging", async () => {
    const app = mkApp();
    const hungerAfrica = (await json(app, "/api/catalog/search?categories=hunger&regions=africa")).body;
    expect(hungerAfrica.total).toBe(1);
    expect(hungerAfrica.items[0].name).toBe("Nairobi Feeding Program");
    expect(hungerAfrica.items[0]).not.toHaveProperty("description");
    const byName = (await json(app, "/api/catalog/search?q=rhino")).body;
    expect(byName.items.map((o: any) => o.name)).toEqual(["Rhino Rescue"]);
    const paged = (await json(app, "/api/catalog/search?limit=1&offset=1")).body;
    expect(paged.total).toBe(4);
    expect(paged.items).toHaveLength(1);
    const bad = await json(app, "/api/catalog/search?categories=nope");
    expect(bad.status).toBe(400);
  });

  it("reports focus pools and serves entries with proofs that verify against the root", async () => {
    const app = mkApp();
    const pool = (await json(app, "/api/catalog/pool?categories=hunger,children-youth&regions=africa,north-america")).body;
    expect(pool.poolSize).toBe(3);
    expect(pool.buckets.map((b: any) => `${b.category}/${b.region}`)).toEqual([
      "hunger/africa",
      "hunger/north-america",
      "children-youth/africa",
    ]);
    const at = pool.buckets.map((b: any) => `${b.bucket}:0`).join(",");
    const entries = (await json(app, `/api/catalog/entries?at=${at},999:0`)).body;
    expect(entries.items).toHaveLength(3);
    for (const e of entries.items) {
      expect(verifyEntryProof(entries.root, e, e.proof)).toBe(true);
    }
    expect((await json(app, "/api/catalog/entries?at=x")).status).toBe(400);
  });

  it("looks up an org by EIN, org id or Endaoment id", async () => {
    const app = mkApp();
    const byEin = (await json(app, "/api/catalog/orgs/40-0000001")).body;
    expect(byEin.org.name).toBe("Nairobi Feeding Program");
    expect(byEin.entries.length).toBe(2); // hunger and children, Africa
    const byId = (await json(app, `/api/catalog/orgs/${byEin.org.orgId}`)).body;
    expect(byId.org.ein).toBe("400000001");
    expect((await json(app, "/api/catalog/orgs/00000000-0000-0000-0000-000000000003")).body.org.name).toBe("Rhino Rescue");
    expect((await json(app, "/api/catalog/orgs/99-9999999")).status).toBe(404);
    expect((await json(app, "/api/catalog/orgs/nope")).status).toBe(400);
  });

  it("passes an org's ENS label and Ethereum org id through, and searches by label or EIN", async () => {
    const ETH_ID = `0x${"ab".repeat(32)}`;
    const named = {
      ...catalog,
      orgs: catalog.orgs.map((o, i) =>
        i === 2
          ? { ...o, label: "rhino-rescue", chains: [{ chainId: 1, orgId: ETH_ID, source: "override" }, { chainId: 10, orgId: o.orgId, source: "default" }] }
          : i === 1
            ? { ...o, label: "Not A Label!", chains: [{ chainId: 1, orgId: `0x${"00".repeat(32)}`, source: "unresolved" }] }
            : o,
      ),
    };
    const app = mkApp(catalogStoreOf(named as typeof catalog));
    const rhino = (await json(app, "/api/catalog/search?q=rhino-rescue")).body.items;
    expect(rhino).toEqual([expect.objectContaining({ name: "Rhino Rescue", label: "rhino-rescue", ethOrgId: ETH_ID })]);
    expect((await json(app, "/api/catalog/search?q=rhino-rescue.org.varada.eth")).body.items.map((o: any) => o.name)).toEqual(["Rhino Rescue"]);
    expect((await json(app, "/api/catalog/search?q=40-0000003")).body.items.map((o: any) => o.name)).toEqual(["Rhino Rescue"]);
    const food = (await json(app, "/api/catalog/search?q=city")).body.items[0];
    expect(food).not.toHaveProperty("label");
    expect(food).not.toHaveProperty("ethOrgId");
  });

  it("gives each org the org id of the indexed chain (Base orgs can differ from Ethereum's)", async () => {
    const ETH_ID = `0x${"ab".repeat(32)}`;
    const BASE_ID = `0x${"cd".repeat(32)}`;
    const named = {
      ...catalog,
      orgs: catalog.orgs.map((o, i) =>
        i === 2
          ? { ...o, label: "rhino-rescue", chains: [{ chainId: 1, orgId: ETH_ID, source: "default" }, { chainId: 8453, orgId: BASE_ID, source: "override" }] }
          : o,
      ),
    };
    const onBase = (await json(mkApp(catalogStoreOf(named as typeof catalog, 8453)), "/api/catalog/search?q=rhino-rescue")).body.items[0];
    expect(onBase).toMatchObject({ ethOrgId: ETH_ID, chainOrgId: BASE_ID });
    const onEth = (await json(mkApp(catalogStoreOf(named as typeof catalog)), "/api/catalog/search?q=rhino-rescue")).body.items[0];
    expect(onEth).toMatchObject({ ethOrgId: ETH_ID, chainOrgId: ETH_ID });
  });

  it("names catalogue orgs by cause id", async () => {
    const app = mkApp();
    const ids = catalog.orgs.slice(0, 2).map((o) => o.causeId);
    const r = (await json(app, `/api/catalog/causes?ids=${ids.join(",")},0x${"00".repeat(32)}`)).body;
    expect(r.items.map((o: any) => o.causeId)).toEqual(ids);
    expect((await json(app, `/api/catalog/orgs/${ids[0]}`)).body.org.causeId).toBe(ids[0]);
    expect((await json(app, "/api/catalog/causes?ids=nope")).status).toBe(400);
  });

  it("answers 503 without a catalogue", async () => {
    const app = mkApp(catalogStoreOf(null));
    for (const p of ["/api/catalog", "/api/catalog/search", "/api/catalog/pool", "/api/catalog/entries?at=1:0", "/api/catalog/orgs/40-0000001", `/api/catalog/causes?ids=0x${"11".repeat(32)}`]) {
      expect((await json(app, p)).status).toBe(503);
    }
  });

  it("serves entries of an older snapshot by root, alongside the main one", async () => {
    const older = buildCatalog([org(1, { name: "Nairobi Feeding Program", nteeCode: "Z00", country: "KEN" }), org(2, { name: "City Food Bank" })]).catalog;
    expect(older.meta.root).not.toBe(catalog.meta.root);
    const [main, dirOld] = [await mkdtemp(join(tmpdir(), "catalog-")), await mkdtemp(join(tmpdir(), "catalog-old-"))];
    await writeCatalog(main, catalog);
    await writeCatalog(dirOld, older);
    const store = createCatalogStore(`${main}, ${dirOld}`, { log: () => {} });
    await store.ready;
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    const app = mkApp(store);
    const pool = (await json(app, "/api/catalog/pool?categories=hunger&regions=north-america")).body;
    const at = `${pool.buckets[0].bucket}:0`;

    const fromOld = await json(app, `/api/catalog/entries?at=${at}&root=${older.meta.root}`);
    expect(fromOld.status).toBe(200);
    expect(fromOld.body.root).toBe(older.meta.root.toLowerCase());
    expect(fromOld.body.items).toHaveLength(1);
    expect(verifyEntryProof(older.meta.root, fromOld.body.items[0], fromOld.body.items[0].proof)).toBe(true);
    const fromMain = await json(app, `/api/catalog/entries?at=${at}&root=${catalog.meta.root.toUpperCase().replace("0X", "0x")}`);
    expect(fromMain.body.root).toBe(catalog.meta.root.toLowerCase());
    // No root: the main snapshot, as before.
    expect((await json(app, `/api/catalog/entries?at=${at}`)).body.root).toBe(catalog.meta.root);

    const unknown = await json(app, `/api/catalog/entries?at=${at}&root=0x${"77".repeat(32)}`);
    expect(unknown).toEqual({ status: 404, body: { error: "catalog_root_unavailable" } });
    expect((await json(app, `/api/catalog/entries?at=${at}&root=0x12`)).status).toBe(400);
    // Nothing loaded yet: 503, not "unknown root".
    expect((await json(mkApp(catalogStoreOf(null)), `/api/catalog/entries?at=${at}&root=${older.meta.root}`)).status).toBe(503);
  });

  it("loads from a directory in the background", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catalog-"));
    await writeCatalog(dir, catalog);
    const store = createCatalogStore(dir);
    await store.ready;
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    const missing = createCatalogStore(join(dir, "missing"), { log: () => {} });
    await missing.ready;
    expect(missing.catalog()).toBeNull();
    missing.stop();
  });
});

describe("catalogue load retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The published files of `c`, served by a fake gateway that answers 500 while `failures()` is true. */
  const gateway = async (c: BuiltCatalog, failures: () => boolean) => {
    const dir = await mkdtemp(join(tmpdir(), "catalog-gw-"));
    await writeCatalog(dir, c);
    const files = new Map<string, string>();
    for (const name of Object.values(CATALOG_FILES)) {
      try {
        files.set(name, await readFile(join(dir, name), "utf8"));
      } catch {
        // optional file (labels) not written for this build
      }
    }
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(url);
      const name = url.split("/").pop()!;
      if (failures()) return { ok: false, status: 500, text: async () => "boom" };
      const body = files.get(name);
      return body === undefined ? { ok: false, status: 404, text: async () => "" } : { ok: true, status: 200, text: async () => body };
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  };

  it("backs off 15 s doubling to a 10 min cap, without jitter", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50, 5000].map((n) => catalogRetryDelay(n))).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000,
    ]);
  });

  it("retries a failed load until it succeeds, then serves the routes", async () => {
    vi.useFakeTimers();
    let failing = true;
    const { fetchFn, calls } = await gateway(catalog, () => failing);
    const logs: string[] = [];
    const store = createCatalogStore("https://gw.test/bzz/abc/", { fetch: fetchFn, log: (m) => logs.push(m) });
    const app = mkApp(store);
    await store.ready; // first attempt failed; ready does not wait for retries
    expect(store.catalog()).toBeNull();
    expect((await json(app, "/api/catalog")).status).toBe(503);

    await vi.advanceTimersByTimeAsync(15_000); // second attempt, still failing
    expect(store.catalog()).toBeNull();
    expect((await json(app, "/api/catalog/pool")).status).toBe(503);

    failing = false;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(store.catalog()).toBeNull(); // the third attempt waits 30 s
    await vi.advanceTimersByTimeAsync(1);
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    expect((await json(app, "/api/catalog/pool?categories=hunger")).status).toBe(200);

    // Error names only: no URLs, no bodies.
    const failed = logs.filter((m) => m.includes("failed"));
    expect(failed).toEqual(["catalogue load failed: Error; retry 1 in 15s", "catalogue load failed: Error; retry 2 in 30s"]);
    expect(logs.join("\n")).not.toMatch(/gw\.test|boom|HTTP/);
    expect(vi.getTimerCount()).toBe(0);
    // Three attempts (each fetches catalog.json, orgs.jsonl, tree.json and labels.json), none after.
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(calls.length).toBe(n);
    store.stop();
  });

  it("does not load again after a success", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => catalog);
    const store = createCatalogStore("https://gw.test/bzz/abc", { load, log: () => {} });
    await store.ready;
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("retries an extra snapshot on its own schedule, independent of the main one", async () => {
    vi.useFakeTimers();
    const older = buildCatalog([org(1, { name: "Nairobi Feeding Program", nteeCode: "Z00", country: "KEN" }), org(2, { name: "City Food Bank" })]).catalog;
    const calls: Record<string, number> = { main: 0, old: 0 };
    const load = vi.fn(async (src: string) => {
      const n = ++calls[src]!;
      if (src === "main") return catalog;
      if (n < 4) throw new TypeError("fetch failed");
      return older;
    });
    const store = createCatalogStore("main,old", { load, log: () => {} });
    await store.ready;
    const app = mkApp(store);
    const pool = (await json(app, "/api/catalog/pool?categories=hunger&regions=north-america")).body;
    const at = `${pool.buckets[0].bucket}:0`;
    // Main serves at once; the older root is unknown until its snapshot loads.
    expect((await json(app, `/api/catalog/entries?at=${at}`)).status).toBe(200);
    expect((await json(app, `/api/catalog/entries?at=${at}&root=${older.meta.root}`)).status).toBe(404);

    await vi.advanceTimersByTimeAsync(15_000 + 30_000);
    expect(calls).toEqual({ main: 1, old: 3 });
    expect((await json(app, `/api/catalog/entries?at=${at}&root=${older.meta.root}`)).status).toBe(404);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual({ main: 1, old: 4 });
    expect((await json(app, `/api/catalog/entries?at=${at}&root=${older.meta.root}`)).status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the main snapshot on its own retry while an extra one has loaded", async () => {
    vi.useFakeTimers();
    const older = buildCatalog([org(1, { name: "Nairobi Feeding Program", nteeCode: "Z00", country: "KEN" })]).catalog;
    let mainCalls = 0;
    const load = vi.fn(async (src: string) => {
      if (src === "old") return older;
      if (++mainCalls < 3) throw new TypeError("fetch failed");
      return catalog;
    });
    const store = createCatalogStore("main,old", { load, log: () => {} });
    await store.ready;
    expect(store.catalog()).toBeNull();
    expect((await json(mkApp(store), "/api/catalog")).status).toBe(503);
    await vi.advanceTimersByTimeAsync(15_000 + 30_000);
    expect(mainCalls).toBe(3);
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    expect(load.mock.calls.filter(([s]) => s === "old")).toHaveLength(1);
  });

  it("treats a catalogue whose root is not a 32-byte hex as a failed load", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    let n = 0;
    const bad = { ...catalog, meta: { ...catalog.meta, root: "0x1234" } } as unknown as BuiltCatalog;
    const load = vi.fn(async () => (++n === 1 ? bad : catalog));
    const store = createCatalogStore("x", { load, log: (m) => logs.push(m) });
    await store.ready;
    expect(store.catalog()).toBeNull();
    expect(logs).toEqual(["catalogue load failed: CatalogRootError; retry 1 in 15s"]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
  });

  it("aborts a load that stalls past the attempt timeout and retries it", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const signals: AbortSignal[] = [];
    let stall = true;
    // A gateway that accepts the request and never answers while `stall` is set.
    const fetchFn = ((_url: string, init?: RequestInit) => {
      signals.push(init!.signal!);
      if (!stall) return Promise.reject(new TypeError("fetch failed"));
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    let n = 0;
    const load = vi.fn(async (_src: string, f?: typeof fetch) => {
      if (++n === 3) return catalog;
      await f!("https://gw.test/bzz/abc/catalog.json");
      return catalog;
    });
    const store = createCatalogStore("https://gw.test/bzz/abc", { load, fetch: fetchFn, attemptTimeoutMs: 60_000, log: (m) => logs.push(m) });
    let settled = false;
    void store.ready.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(signals[0]!.aborted).toBe(true);
    expect(logs).toEqual(["catalogue load failed: CatalogTimeoutError; retry 1 in 15s"]);
    stall = false;
    await vi.advanceTimersByTimeAsync(15_000 + 30_000);
    expect(store.catalog()?.meta.root).toBe(catalog.meta.root);
    expect(load).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a load still in flight on stop(), and does not retry it", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchFn = ((_url: string, init?: RequestInit) => {
      signal = init!.signal!;
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const load = vi.fn(async (_src: string, f?: typeof fetch) => {
      await f!("https://gw.test/bzz/abc/catalog.json");
      return catalog;
    });
    const logs: string[] = [];
    const store = createCatalogStore("https://gw.test/bzz/abc", { load, fetch: fetchFn, log: (m) => logs.push(m) });
    await vi.advanceTimersByTimeAsync(0);
    store.stop();
    await store.ready;
    expect(signal!.aborted).toBe(true);
    expect(logs).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stops retrying on stop(), and unrefs its timers", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => {
      throw new Error("down");
    });
    const store = createCatalogStore("x", { load, log: () => {} });
    await store.ready;
    expect(vi.getTimerCount()).toBe(1);
    store.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(load).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
    const unref = vi.spyOn(globalThis, "setTimeout");
    const real = createCatalogStore("x", { load, log: () => {} });
    await real.ready;
    const handle = unref.mock.results.at(-1)!.value as NodeJS.Timeout;
    expect(handle.hasRef()).toBe(false);
    real.stop();
    unref.mockRestore();
  });
});
