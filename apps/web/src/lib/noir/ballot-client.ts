/**
 * Page side of the ballot worker: one worker per page load, started on the first ballot. The static
 * assets live under `<site>/noir/` (copied from the SDK by `scripts/noir-assets.mjs`).
 */
import { siteBase } from "../base";
import type { NoirBallotJob, NoirBallotResult } from "./ballot-builder";
import { BALLOT_SRS_POINTS, type BallotAssetUrls, type BallotWorkerRequest, type BallotWorkerResponse } from "./ballot-protocol";

/** Site-relative paths of the ballot assets (public/noir/). */
export const NOIR_ASSET_PATHS = {
  circuit: "noir/ballot.json",
  srs: "noir/ballot-srs.json",
} as const;

export type NoirBallotBuilder = (job: NoirBallotJob) => Promise<NoirBallotResult>;

/** Absolute asset URLs against the page (a worker resolves relative URLs against its own script). */
export function ballotAssetUrls(base: string = siteBase(), origin: string = typeof location !== "undefined" ? location.href : "http://localhost/"): BallotAssetUrls {
  const abs = (p: string) => new URL(`${base}${p}`, origin).href;
  return { circuitUrl: abs(NOIR_ASSET_PATHS.circuit), srsUrl: abs(NOIR_ASSET_PATHS.srs), srsPoints: BALLOT_SRS_POINTS };
}

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, { resolve(r: NoirBallotResult): void; reject(e: Error): void }>();

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL("./ballot.worker.ts", import.meta.url), { type: "module", name: "varada-ballot" });
  w.onmessage = (ev: MessageEvent<BallotWorkerResponse>) => {
    const p = pending.get(ev.data.id);
    if (!p) return;
    pending.delete(ev.data.id);
    if (ev.data.ok) p.resolve(ev.data.result);
    else p.reject(new Error(ev.data.error));
  };
  w.onerror = (ev) => {
    const err = new Error(`Ballot worker failed: ${ev.message || "could not start"}`);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    w.terminate();
    if (worker === w) worker = undefined;
  };
  worker = w;
  return w;
}

/** Builds ballots in the worker. */
export const workerBallotBuilder: NoirBallotBuilder = (job) =>
  new Promise<NoirBallotResult>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const req: BallotWorkerRequest = { id, job, assets: ballotAssetUrls() };
    getWorker().postMessage(req);
  });
