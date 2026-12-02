import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noirKeygen, publicKeyOf, GRUMPKIN_ORDER } from "@varada/sdk/noir";
import {
  BASE_L0_LABEL,
  combineShares,
  custodyTag,
  newKeyFile,
  parseKeyFile,
  splitKey,
  verifyShare,
  type ShareFile,
} from "../scripts/noir-key-lib.js";
import { parseNoirDecryptorKeys } from "../src/keeper/noir.js";

// Every key here is a fresh TEST key; nothing reads ~/.varada.
const testKey = () => noirKeygen();

describe("custody tag", () => {
  it("is keccak256 of the label, as DeployBase registered key 1 on Base", () => {
    // KeyAdded(1, …, custody) on Base, and `cast keccak "varada base L0 keeper key 2026-11-14"`.
    expect(custodyTag(BASE_L0_LABEL)).toBe("0x5f6c8ac657cffbdc003b970cce2022ae4c0340f071c18092b4b8dfdabffc5f50");
    expect(() => custodyTag("  ")).toThrow(/empty/);
  });
});

describe("key files", () => {
  it("keygen writes a key whose public key is the SDK's", () => {
    const k = newKeyFile("varada base L0 test key 2026-11-23");
    const parsed = parseKeyFile(JSON.stringify(k));
    expect(parsed.pk).toEqual(publicKeyOf(BigInt(k.sk)));
    expect(BigInt(k.pk.x)).toBe(parsed.pk.x);
    expect(k.custody).toBe(custodyTag(k.label));
  });

  it("reads older layouts and bare scalars, and refuses a mismatched public key", () => {
    const { sk, pk } = testKey();
    const hex = `0x${sk.toString(16)}`;
    expect(parseKeyFile(hex).pk).toEqual(pk);
    expect(parseKeyFile(sk.toString()).pk).toEqual(pk);
    expect(parseKeyFile(JSON.stringify({ secretKey: hex, pkX: `0x${pk.x.toString(16)}`, pkY: pk.y.toString() })).pk).toEqual(pk);
    expect(parseKeyFile(JSON.stringify({ privateKey: hex, publicKey: { x: pk.x.toString(), y: pk.y.toString() } })).filePk).toEqual(pk);
    expect(() => parseKeyFile(JSON.stringify({ sk: hex, pk: { x: "0x1", y: "0x2" } }))).toThrow(/not sk\*G/);
    expect(() => parseKeyFile(JSON.stringify({ hello: 1 }))).toThrow(/no secret scalar/);
    expect(() => parseKeyFile("0x0")).toThrow(/out of range/);
    expect(() => parseKeyFile(`0x${GRUMPKIN_ORDER.toString(16)}`)).toThrow(/out of range/);
  });
});

describe("Shamir 2-of-3 with Feldman commitments", () => {
  it("every pair recombines to the key; one share alone does not", () => {
    const { sk, pk } = testKey();
    const set = splitKey({ sk, label: "varada base L1 test key 2026-11-23 2-of-3" });
    expect(set).toHaveLength(3);
    expect(new Set(set.map((s) => s.setId)).size).toBe(1);
    expect(BigInt(set[0]!.pk.x)).toBe(pk.x);
    for (const [a, b] of [[0, 1], [0, 2], [1, 2], [2, 0]] as const) {
      expect(combineShares([set[a]!, set[b]!]).sk).toBe(sk);
    }
    expect(combineShares(set).sk).toBe(sk);
    expect(() => combineShares([set[1]!])).toThrow(/need 2 distinct shares/);
    expect(() => combineShares([set[1]!, set[1]!])).toThrow(/need 2 distinct shares/);
    // A share value is not the key.
    for (const s of set) expect(BigInt(s.share)).not.toBe(sk);
  });

  it("supports other thresholds", () => {
    const { sk } = testKey();
    const set = splitKey({ sk, label: "t" }, { threshold: 3, shares: 5 });
    expect(combineShares([set[4]!, set[0]!, set[2]!]).sk).toBe(sk);
    expect(() => combineShares([set[4]!, set[0]!])).toThrow(/need 3/);
    expect(() => splitKey({ sk, label: "t" }, { threshold: 1 })).toThrow(/at least 2/);
    expect(() => splitKey({ sk, label: "t" }, { threshold: 3, shares: 2 })).toThrow(/between/);
  });

  it("rejects tampered shares and mixed sets", () => {
    const { sk } = testKey();
    const set = splitKey({ sk, label: "t" });
    const bad: ShareFile = { ...set[0]!, share: `0x${(BigInt(set[0]!.share) + 1n).toString(16).padStart(64, "0")}` };
    expect(() => verifyShare(bad)).toThrow(/does not match the commitments/);
    expect(() => combineShares([bad, set[1]!])).toThrow(/does not match/);
    const wrongPk: ShareFile = { ...set[0]!, pk: set[0]!.commitments[1]! };
    expect(() => verifyShare(wrongPk)).toThrow(/first commitment/);
    const other = splitKey({ sk, label: "t" });
    expect(() => combineShares([set[0]!, other[1]!])).toThrow(/different splits/);
  });
});

describe("CLI", () => {
  const cli = resolve(__dirname, "../scripts/noir-key.ts");
  const tsx = resolve(__dirname, "../node_modules/.bin/tsx");
  const run = (...args: string[]) => execFileSync(tsx, [cli, ...args], { encoding: "utf8" });

  it("keygen, split, verify-share, combine and secret-json on files, never printing the secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "noir-key-"));
    const keyPath = join(dir, "key.json");
    const out = run("keygen", "--out", keyPath, "--label", "varada base L0 test key 2026-11-23");
    const key = JSON.parse(readFileSync(keyPath, "utf8"));
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(out).toContain(key.pk.x);
    expect(out).toContain("addKey(uint256,uint256,bytes32)");
    expect(out).not.toContain(key.sk.slice(2));
    expect(() => run("keygen", "--out", keyPath, "--label", "x")).toThrow();

    const sharesDir = join(dir, "shares");
    const split = run("split", "--key", keyPath, "--out-dir", sharesDir);
    expect(split).toContain("every pair recombines");
    expect(split).not.toContain(key.sk.slice(2));
    const files = readdirSync(sharesDir).map((f) => join(sharesDir, f)).sort();
    expect(files).toHaveLength(3);
    for (const f of files) expect(statSync(f).mode & 0o777).toBe(0o600);
    const shareValues = files.map((f) => JSON.parse(readFileSync(f, "utf8")).share.slice(2));
    const verified = run("verify-share", "--share", files[0]!, "--share", files[2]!);
    expect(verified).toContain("share 1 of 3");
    for (const s of shareValues) expect(verified).not.toContain(s);

    const back = join(dir, "back.json");
    run("combine", "--share", files[2]!, "--share", files[1]!, "--out", back);
    expect(JSON.parse(readFileSync(back, "utf8")).sk).toBe(key.sk);
    expect(statSync(back).mode & 0o777).toBe(0o600);

    const current = join(dir, "current.json");
    writeFileSync(current, JSON.stringify({ keeperPrivateKey: "0xabc", baseRpcUrl: "https://rpc.example" }));
    const next = join(dir, "next.json");
    const merged = run("secret-json", "--key", back, "--current", current, "--out", next);
    expect(merged).not.toContain(key.sk.slice(2));
    expect(JSON.parse(readFileSync(next, "utf8"))).toEqual({ keeperPrivateKey: "0xabc", baseRpcUrl: "https://rpc.example", noirDecryptorKey: key.sk });

    const second = join(dir, "second.json");
    run("keygen", "--out", second, "--label", "varada base L0 test key 2026-11-30");
    const both = join(dir, "both.json");
    run("secret-json", "--key", second, "--current", next, "--out", both, "--append");
    const sk2 = JSON.parse(readFileSync(second, "utf8")).sk;
    expect(JSON.parse(readFileSync(both, "utf8")).noirDecryptorKey).toBe(`${key.sk},${sk2}`);
    // The keeper reads the field exactly as written (NOIR_DECRYPTOR_KEY from noirDecryptorKey).
    expect(parseNoirDecryptorKeys(JSON.parse(readFileSync(next, "utf8")).noirDecryptorKey).map((k) => k.sk)).toEqual([BigInt(key.sk)]);
    expect(parseNoirDecryptorKeys(JSON.parse(readFileSync(both, "utf8")).noirDecryptorKey).map((k) => k.sk)).toEqual([BigInt(key.sk), BigInt(sk2)]);

    const pub = run("pubkey", "--key", back);
    expect(pub).toContain(key.pk.x);
    expect(pub).toContain(custodyTag("varada base L0 test key 2026-11-23"));
    expect(pub).not.toContain(key.sk.slice(2));
    expect(run("custody", "--label", BASE_L0_LABEL).trim()).toBe(custodyTag(BASE_L0_LABEL));
  }, 60_000);

  /** Runs the CLI expecting it to fail; returns its stderr. */
  const runFails = (...args: string[]): string => {
    try {
      execFileSync(tsx, [cli, ...args], { encoding: "utf8", stdio: "pipe" });
    } catch (e) {
      return String((e as { stderr?: unknown }).stderr ?? "");
    }
    throw new Error("expected the CLI to fail");
  };

  it("secret-json --append reads a JSON-shaped field as the keeper does and writes scalars, or refuses", () => {
    const dir = mkdtempSync(join(tmpdir(), "noir-key-"));
    const a = testKey();
    const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
    const newKey = join(dir, "new.json");
    run("keygen", "--out", newKey, "--label", "varada base L0 test key 2026-12-01");
    const sk2 = JSON.parse(readFileSync(newKey, "utf8")).sk as string;

    // The keygen JSON (commas inside) as the current value: parsed, not split on commas.
    const current = join(dir, "current.json");
    const field = JSON.stringify({ sk: hex(a.sk), pk: { x: hex(a.pk.x), y: hex(a.pk.y) }, keyId: 1 });
    writeFileSync(current, JSON.stringify({ keeperPrivateKey: "0xabc", noirDecryptorKey: field }));
    const out = join(dir, "out.json");
    run("secret-json", "--key", newKey, "--current", current, "--out", out, "--append");
    const written = JSON.parse(readFileSync(out, "utf8")).noirDecryptorKey as string;
    expect(written).toBe(`${hex(a.sk)},${sk2}`);
    expect(parseNoirDecryptorKeys(written).map((k) => k.sk)).toEqual([a.sk, BigInt(sk2)]);

    // {"keys": [...]} too; a key already there is not duplicated.
    const listed = join(dir, "listed.json");
    writeFileSync(listed, JSON.stringify({ noirDecryptorKey: JSON.stringify({ keys: [{ sk: hex(a.sk) }, { sk: sk2 }] }) }));
    const out2 = join(dir, "out2.json");
    run("secret-json", "--key", newKey, "--current", listed, "--out", out2, "--append");
    expect(JSON.parse(readFileSync(out2, "utf8")).noirDecryptorKey).toBe(`${hex(a.sk)},${sk2}`);

    // A value the keeper could not read is refused, and nothing is written.
    const broken = join(dir, "broken.json");
    writeFileSync(broken, JSON.stringify({ noirDecryptorKey: '{"sk":"0x12",' }));
    const err = runFails("secret-json", "--key", newKey, "--current", broken, "--out", join(dir, "out3.json"), "--append");
    expect(err).toMatch(/not a decryptor key the keeper can read/);
    expect(existsSync(join(dir, "out3.json"))).toBe(false);
  }, 60_000);

  it("names a file that is not valid JSON without quoting it", () => {
    const dir = mkdtempSync(join(tmpdir(), "noir-key-"));
    const key = join(dir, "key.json");
    run("keygen", "--out", key, "--label", "varada base L0 test key 2026-12-02");
    const fragment = "5ec7e7ab5ec7e7ab";
    const bad = join(dir, "bad.json");
    writeFileSync(bad, `{"share": "0x${fragment}", oops`);
    for (const args of [
      ["verify-share", "--share", bad],
      ["combine", "--share", bad, "--share", bad, "--out", join(dir, "c.json")],
      ["secret-json", "--key", key, "--current", bad, "--out", join(dir, "s.json")],
    ]) {
      const err = runFails(...args);
      expect(err).toContain(`${bad} is not valid JSON`);
      expect(err).not.toContain(fragment);
    }
  }, 60_000);
});
