/// <reference lib="webworker" />
/**
 * Ballot Web Worker: builds a Noir ballot off the main thread so the circuit WASM (noir_js) and the
 * optional prover (bb.js) never block the page. Both load lazily, on the first ballot. The page
 * passes absolute URLs of the static assets (the circuit and the SRS slice), so the worker never
 * needs to know where the site is served from.
 */
import type { NoirCompiledCircuit } from "@varada/sdk/noir";
import { buildNoirBallot, type NoirSrs } from "./ballot-builder";
import { parseSrs, type BallotSrsFile, type BallotWorkerRequest, type BallotWorkerResponse } from "./ballot-protocol";

declare const self: DedicatedWorkerGlobalScope;

let circuit: Promise<NoirCompiledCircuit> | undefined;
let srs: Promise<NoirSrs> | undefined;


function loadCircuit(url: string): Promise<NoirCompiledCircuit> {
  circuit ??= fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" }).then(async (r) => {
    if (!r.ok) throw new Error(`ballot circuit: HTTP ${r.status}`);
    return (await r.json()) as NoirCompiledCircuit;
  });
  circuit.catch(() => (circuit = undefined));
  return circuit;
}

function loadSrs(url: string, points: number): Promise<NoirSrs> {
  srs ??= fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" }).then(async (r) => {
    if (!r.ok) throw new Error(`ballot SRS: HTTP ${r.status}`);
    return parseSrs((await r.json()) as BallotSrsFile, points);
  });
  srs.catch(() => (srs = undefined));
  return srs;
}

self.onmessage = async (ev: MessageEvent<BallotWorkerRequest>) => {
  const { id, job, assets } = ev.data;
  try {
    const result = await buildNoirBallot(job, {
      circuit: await loadCircuit(assets.circuitUrl),
      srs: () => loadSrs(assets.srsUrl, assets.srsPoints),
    });
    self.postMessage({ id, ok: true, result } satisfies BallotWorkerResponse);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies BallotWorkerResponse);
  }
};
