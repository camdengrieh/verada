import { BarretenbergSync } from "@aztec/bb.js";
import { describe, expect, it } from "vitest";
import {
  FIELD_MODULUS,
  GRUMPKIN_G,
  GRUMPKIN_ORDER,
  NOIR_MAX_OPTIONS,
  compress3,
  decodeNoirBallot,
  encodeNoirBallot,
  decryptBallot,
  decryptChoice,
  encryptBallot,
  isOnCurve,
  noirChainStep,
  noirKeygen,
  noirWinnerOf,
  poseidon2Permutation,
  randomScalar,
  scalarMul,
  sponge,
  stateCommitment,
  checkPinnedNoirKey,
  NoirKeyMismatch,
  NoirKeyNotPinned,
} from "../../src/noir/index.js";
import { getDeployment } from "../../src/addresses.js";

const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;

describe("Poseidon2 (BN254, t = 4)", () => {
  it("matches circuits/voting/lib test_chain_step_vector and NoirBallotChain (test_chainStepMatchesNoir)", () => {
    const h = noirChainStep(42n, { voter: "0x00000000000000000000000000000000000a11cE", weight: 1000n, ex: 1n, ey: 2n, c: 3n });
    expect(hex(h)).toBe("0x26dbcdf75a7392fe7a112ccf26a26a2b2b13039a6899aeeb05c14e9cb6492808");
  });

  it("matches Barretenberg's poseidon2Permutation on random states", async () => {
    const bb = await BarretenbergSync.initSingleton();
    const toBytes = (v: bigint) => Uint8Array.from(Buffer.from(v.toString(16).padStart(64, "0"), "hex"));
    for (let i = 0; i < 8; i++) {
      const s = [0, 1, 2, 3].map(() => randomScalar() % FIELD_MODULUS) as [bigint, bigint, bigint, bigint];
      if (i === 0) s.splice(0, 4, 0n, 1n, 2n, 3n);
      const { outputs } = bb.poseidon2Permutation({ inputs: s.map(toBytes) });
      const want = outputs.map((o: Uint8Array) => BigInt(`0x${Buffer.from(o).toString("hex")}`));
      expect(poseidon2Permutation(s)).toEqual(want);
    }
  });

  it("sponge domains and lengths differ (lib test_sponge_domains_differ)", () => {
    expect(sponge(1n, [1n, 2n])).not.toBe(sponge(3n, [1n, 2n]));
    expect(sponge(1n, [1n, 2n])).not.toBe(sponge(1n, [1n, 2n, 0n]));
    expect(compress3(1n, 2n, 3n, 4n)).toBe(poseidon2Permutation([1n, 2n, 3n, 4n])[0]);
  });
});

describe("Grumpkin", () => {
  it("has the generator on the curve and order * G at infinity", () => {
    expect(isOnCurve(GRUMPKIN_G)).toBe(true);
    expect(() => scalarMul(GRUMPKIN_ORDER)).toThrow();
    const a = randomScalar();
    const b = randomScalar();
    expect(scalarMul(a, scalarMul(b))).toEqual(scalarMul(b, scalarMul(a)));
  });

  it("rejects off-curve and non-canonical points like NoirVotingScheme._onCurve", () => {
    expect(isOnCurve({ x: 0n, y: 0n })).toBe(false);
    expect(isOnCurve({ x: GRUMPKIN_G.x + FIELD_MODULUS, y: GRUMPKIN_G.y })).toBe(false);
  });
});

describe("pinned decryptor keys", () => {
  it("accepts only a pinned key id whose read key equals the pin", () => {
    const a = noirKeygen().pk;
    const b = noirKeygen().pk;
    const pins = { 1: a };
    expect(checkPinnedNoirKey(pins, 1, { ...a })).toEqual(a);
    expect(() => checkPinnedNoirKey(pins, 1, b)).toThrow(NoirKeyMismatch);
    expect(() => checkPinnedNoirKey(pins, 1, { x: a.x, y: b.y })).toThrow(NoirKeyMismatch);
    expect(() => checkPinnedNoirKey(pins, 2, b)).toThrow(NoirKeyNotPinned);
    expect(() => checkPinnedNoirKey(pins, 2, b)).toThrow(/key 2, which this version of the site does not know yet/);
    // Inherited properties are not pins.
    expect(() => checkPinnedNoirKey(Object.create({ 3: a }) as Record<number, typeof a>, 3, a)).toThrow(NoirKeyNotPinned);
    expect(() => checkPinnedNoirKey(pins, 0, a)).toThrow(NoirKeyNotPinned);
  });

  it("the bundled Base record pins its default key", () => {
    const d = getDeployment(8453);
    expect(checkPinnedNoirKey(d.noir!.keys, d.noir!.keyId, d.noir!.keys[1]!)).toBe(d.noir!.keys[1]);
    expect(isOnCurve(d.noir!.keys[1]!)).toBe(true);
  });
});

describe("ballots", () => {
  const { sk, pk } = noirKeygen();
  const voter = "0x000000000000000000000000000000000000fEED" as const;

  it("round-trips every option and binds the voter and the poll (lib test_copied_ballot_is_garbage)", () => {
    for (const choice of [0, 1, 17, 31]) {
      const b = encryptBallot({ pk, pollId: 42n, voter, optionCount: 32, choice });
      expect(decodeNoirBallot(b.bytes)).toEqual({ ex: b.ex, ey: b.ey, c: b.c });
      expect(decryptChoice(sk, { ...b, voter }, 42n, 32)).toBe(choice);
      expect(decryptChoice(sk, { ...b, voter: "0x0000000000000000000000000000000000000b0b" }, 42n, 32)).toBeNull();
      expect(decryptChoice(sk, { ...b, voter }, 43n, 32)).toBeNull();
    }
  });

  it("refuses out-of-range choices and malformed bytes", () => {
    expect(() => encryptBallot({ pk, pollId: 1n, voter, optionCount: 4, choice: 4 })).toThrow();
    expect(() => encryptBallot({ pk, pollId: 1n, voter, optionCount: 33, choice: 0 })).toThrow();
    expect(() => decodeNoirBallot("0x00")).toThrow();
    const b = encryptBallot({ pk, pollId: 1n, voter, optionCount: 4, choice: 1 });
    const nonCanonical = encodeNoirBallot({ ex: b.ex, ey: b.ey, c: FIELD_MODULUS });
    expect(() => decodeNoirBallot(nonCanonical)).toThrow();
    const offCurve = `0x${"00".repeat(31)}01${"00".repeat(31)}02${"00".repeat(32)}` as const;
    expect(() => decodeNoirBallot(offCurve)).toThrow();
  });

  it("decrypts to the keystream-shifted plaintext under the wrong key", () => {
    const other = noirKeygen();
    const b = encryptBallot({ pk, pollId: 7n, voter, optionCount: 3, choice: 2 });
    expect(decryptBallot(other.sk, { ...b, voter }, 7n)).not.toBe(2n);
  });
});

describe("tally rules", () => {
  it("matches lib test_winner_rules", () => {
    const c = new Array<bigint>(NOIR_MAX_OPTIONS).fill(0n);
    expect(noirWinnerOf(c, 4, 0, 0n, 0)).toBe(255);
    c[1] = 10n;
    c[2] = 10n;
    expect(noirWinnerOf(c, 4, 2, 0n, 0)).toBe(1);
    expect(noirWinnerOf(c, 4, 2, 11n, 0)).toBe(255);
    expect(noirWinnerOf(c, 4, 2, 10n, 3)).toBe(255);
    expect(noirWinnerOf(c, 4, 3, 10n, 3)).toBe(1);
    c[5] = 99n;
    expect(noirWinnerOf(c, 4, 3, 0n, 0)).toBe(1);
  });

  it("state commitments need all 32 counts", () => {
    expect(() => stateCommitment([1n], 1, 0n)).toThrow();
    expect(typeof stateCommitment(new Array(32).fill(0n), 0, 5n)).toBe("bigint");
  });
});
