import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { getPackReport, toPreviewReport } from "@/lib/report-pack";

const REF = "6ffc1f70421ee162b4653ab3410f7fdfb92deb59b0d722a36c4a58be7b8131bf";
const cfg = { reportsPackRef: REF, swarmGatewayUrl: "https://gw.example" };
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

describe("curator report packs", () => {
  it("reads a cause's report from <gateway>/bzz/<ref>/<label>/report.json", async () => {
    const fn = vi.fn(async () => res({ epoch: 0, catalogVersion: 1, title: "T", intro: "I", generatedAt: "now", regions: [{ region: "africa", weight: 5, summary: "s", events: [{ title: "e", url: "https://x", date: "2026-11-06", summary: "es" }], picks: [{ name: "Org", orgId: "0x1", catalogIndex: 2, score: 70, reasons: "r", sources: ["https://s"] }], newsletter: "n" }] }));
    const r = await getPackReport(cfg, "Hunger", fn as never);
    expect(fn).toHaveBeenCalledWith(`https://gw.example/bzz/${REF}/hunger/report.json`, expect.anything());
    expect(r).toMatchObject({ epoch: "0", title: "T", regions: [{ region: "africa", verified: false, picksRoot: null, picks: [{ rank: 0, name: "Org", score: 70 }] }] });
  });

  it("answers null without a pack, a gateway, a known cause or a file", async () => {
    const fn = vi.fn(async () => res({}, 404));
    expect(await getPackReport({ swarmGatewayUrl: "https://gw.example" }, "hunger", fn as never)).toBeNull();
    expect(await getPackReport({ reportsPackRef: REF }, "hunger", fn as never)).toBeNull();
    expect(await getPackReport(cfg, "nope", fn as never)).toBeNull();
    expect(fn).not.toHaveBeenCalled();
    expect(await getPackReport(cfg, "hunger", fn as never)).toBeNull();
    await expect(getPackReport(cfg, "hunger", (async () => res({}, 500)) as never)).rejects.toThrow(/500/);
  });

  it("treats pack data as untrusted: drops unknown regions and bad rows, clamps numbers", () => {
    const r = toPreviewReport({ epoch: "x", regions: [{ region: "mars" }, { region: "europe", weight: 99999, picks: [{ name: "A", score: 500 }, { score: 5 }, "junk"], events: [{ summary: "no title" }] }] })!;
    expect(r.regions).toHaveLength(1);
    expect(r.regions[0]).toMatchObject({ region: "europe", weight: 10000, events: [], picks: [{ name: "A", score: 100, rank: 0 }] });
    expect(toPreviewReport({ regions: [] })).toBeNull();
    expect(toPreviewReport("nope")).toBeNull();
  });

  it("parses a real curator report", () => {
    const path = new URL("../../../agents/curations/hunger/prelaunch/report.json", import.meta.url);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return; // curation outputs are not committed
    }
    const r = toPreviewReport(JSON.parse(raw))!;
    expect(r.regions).toHaveLength(8);
    expect(r.regions.reduce((a, x) => a + x.picks.length, 0)).toBeGreaterThan(100);
    expect(r.regions.every((x) => !x.verified)).toBe(true);
  });
});
