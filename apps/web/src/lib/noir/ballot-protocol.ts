/** Messages between the page and the ballot worker (structured clone: bigints pass as they are). */
import type { NoirBallotJob, NoirBallotResult, NoirSrs } from "./ballot-builder";

/** Points the ballot circuit's prover needs (4,328 gates, dyadic size 2^13, plus one). */
export const BALLOT_SRS_POINTS = 8193;

export interface BallotAssetUrls {
  circuitUrl: string;
  /** `ballot-srs.json` (scripts/noir-assets.mjs). */
  srsUrl: string;
  srsPoints: number;
}

/** `public/noir/ballot-srs.json`: the CRS slice, hex (the site bundle holds no binary files). */
export interface BallotSrsFile {
  points: number;
  g1: string;
  g2: string;
}

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error("the ballot SRS file is not hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Decodes and size-checks the SRS file. */
export function parseSrs(file: BallotSrsFile, points: number): NoirSrs {
  const g1 = fromHex(file.g1);
  const g2 = fromHex(file.g2);
  if (file.points < points || g1.length < points * 64 || g2.length !== 128) throw new Error("the ballot SRS file has the wrong size");
  return { g1: g1.subarray(0, points * 64), g2, points };
}

export interface BallotWorkerRequest {
  id: number;
  job: NoirBallotJob;
  assets: BallotAssetUrls;
}

export type BallotWorkerResponse = { id: number; ok: true; result: NoirBallotResult } | { id: number; ok: false; error: string };
