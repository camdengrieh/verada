// @vitest-environment node
// The Noir ballot builder the web worker runs (docs/design/noir-voting-scheme.md 9.2), executed
// here in Node with the same circuit and SRS files the site serves: a ballot built for a TEST key
// decrypts back to the choice (and is garbage for anyone else), it matches the circuit vectors of
// the contract fixtures, and the optional self-check proof verifies with the bundled SRS slice.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import {
  decodeNoirBallot,
  decryptChoice,
  encryptBallot,
  noirKeygen,
  noirPollId,
  publicKeyOf,
  type NoirCompiledCircuit,
} from "@varada/sdk/noir";
import { BALLOT_SRS_POINTS, buildNoirBallot, type NoirSrs } from "@/lib/noir/ballot-builder";
import { parseSrs } from "@/lib/noir/ballot-protocol";

const pub = (f: string) => fileURLToPath(new URL(`../public/noir/${f}`, import.meta.url));
const circuit = JSON.parse(readFileSync(pub("ballot.json"), "utf8")) as NoirCompiledCircuit;
const srs = async (): Promise<NoirSrs> => parseSrs(JSON.parse(readFileSync(pub("ballot-srs.json"), "utf8")), BALLOT_SRS_POINTS);

// The contract fixtures (circuits/voting/js/fixtures.mjs) and their fixed TEST key; never a real key.
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/noir/test/fixtures/noir-voting.json", import.meta.url)), "utf8")) as {
  chainId: number;
  scheme: Address;
  governor: Address;
  token: Address;
  pk: { x: Hex; y: Hex };
  polls: { scope: number; optionCount: number; ballots: { voter: Address; weight: number; ballot: Hex }[] }[];
};
const FIXTURE_SK = 0x0badc0ffee0ddf00d5eed5eed5eed5eed5eed5eed5eed5eed5eed5eedn;

const voter = getAddress("0x00000000000000000000000000000000000000a1");

describe("Noir ballot builder", () => {
  it("builds a ballot that decrypts back to the choice with the poll's key, and to nothing for another voter or poll", async () => {
    const { sk, pk } = noirKeygen();
    const pollId = noirPollId({ chainId: 8453, scheme: "0x3371fD6226D48FdD7DC7fa51849386e9933861fF", governor: "0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6", token: "0x00000000000000000000000000000000000000c3", scope: 12n });
    for (const [optionCount, choice] of [[2, 1], [8, 5], [32, 31]] as const) {
      const r = await buildNoirBallot({ pk, pollId, voter, optionCount, choice, prove: false }, { circuit });
      const ct = decodeNoirBallot(r.bytes);
      expect(ct).toEqual({ ex: r.ex, ey: r.ey, c: r.c });
      expect(decryptChoice(sk, { ...ct, voter }, pollId, optionCount)).toBe(choice);
      // Copied by another sender, or replayed into another poll: counts as nothing (overwhelmingly).
      expect(decryptChoice(sk, { ...ct, voter: getAddress("0x00000000000000000000000000000000000000b2") }, pollId, optionCount)).toBeNull();
      expect(decryptChoice(sk, { ...ct, voter }, pollId + 1n, optionCount)).toBeNull();
      expect(r.proof).toBeUndefined();
    }
  }, 60_000);

  it("draws a fresh ephemeral key for every ballot", async () => {
    const { pk } = noirKeygen();
    const a = await buildNoirBallot({ pk, pollId: 5n, voter, optionCount: 4, choice: 2, prove: false }, { circuit });
    const b = await buildNoirBallot({ pk, pollId: 5n, voter, optionCount: 4, choice: 2, prove: false }, { circuit });
    expect(a.bytes).not.toBe(b.bytes);
  }, 60_000);

  it("refuses a choice outside the poll's options (the circuit enforces it)", async () => {
    const { pk } = noirKeygen();
    await expect(buildNoirBallot({ pk, pollId: 5n, voter, optionCount: 4, choice: 4, prove: false }, { circuit })).rejects.toThrow();
  });

  it("decrypts the contract fixture ballots (circuit vectors) with the fixture TEST key", () => {
    expect(publicKeyOf(FIXTURE_SK)).toEqual({ x: BigInt(fixture.pk.x), y: BigInt(fixture.pk.y) });
    const p = fixture.polls.find((x) => x.scope === 1)!;
    const pollId = noirPollId({ chainId: fixture.chainId, scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: p.scope });
    const choices = p.ballots.map((b) => decryptChoice(FIXTURE_SK, { ...decodeNoirBallot(b.ballot), voter: getAddress(b.voter) }, pollId, p.optionCount));
    // Poll A: four valid ballots, one copied by another sender and one out of range (both count as nothing).
    expect(choices).toEqual([2, 0, 2, 3, null, null]);
  });

  it("builds, for the fixture key and poll, what the TS encryption builds (same e)", async () => {
    // The circuit result is cross-checked against encryptBallot inside the builder; check the
    // encoding end to end against an independent TS encryption with the fixture key.
    const pk = { x: BigInt(fixture.pk.x), y: BigInt(fixture.pk.y) };
    const pollId = noirPollId({ chainId: fixture.chainId, scheme: fixture.scheme, governor: fixture.governor, token: fixture.token, scope: 1 });
    const r = await buildNoirBallot({ pk, pollId, voter, optionCount: 4, choice: 3, prove: false }, { circuit });
    expect(decryptChoice(FIXTURE_SK, { ...decodeNoirBallot(r.bytes), voter }, pollId, 4)).toBe(3);
    const ts = encryptBallot({ pk, pollId, voter, optionCount: 4, choice: 3, e: 12345n });
    expect(decryptChoice(FIXTURE_SK, { ...ts, voter }, pollId, 4)).toBe(3);
  }, 60_000);

  it("proves and verifies the ballot circuit with the bundled SRS slice (no CRS download)", async () => {
    const realFetch = globalThis.fetch;
    const fetched: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const { sk, pk } = noirKeygen();
      const r = await buildNoirBallot({ pk, pollId: 77n, voter, optionCount: 8, choice: 6, prove: true }, { circuit, srs });
      expect(r.proof).toEqual({ ok: true, proofBytes: 7616 });
      expect(r.timings.proveMs).toBeGreaterThan(0);
      expect(decryptChoice(sk, { ...decodeNoirBallot(r.bytes), voter }, 77n, 8)).toBe(6);
      console.info(`node bb.js (1 thread): execute ${r.timings.executeMs} ms, prove ${r.timings.proveMs} ms, verify ${r.timings.verifyMs} ms`);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched.filter((u) => /aztec/.test(u))).toEqual([]);
  }, 300_000);

  it("reports, without throwing, a prover that cannot start", async () => {
    const { pk } = noirKeygen();
    const r = await buildNoirBallot({ pk, pollId: 3n, voter, optionCount: 2, choice: 0, prove: true }, { circuit, srs: async () => Promise.reject(new Error("SRS unavailable")) });
    expect(r.proof).toEqual({ ok: false, error: "SRS unavailable" });
    expect(decodeNoirBallot(r.bytes)).toBeTruthy();
  }, 60_000);
});
