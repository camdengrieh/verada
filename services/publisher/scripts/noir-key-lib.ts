// Noir decryptor key ceremony (design WP6, docs/NOIR_KEY_CEREMONY.md): key files, the custody tag,
// and a Shamir t-of-n backup of the secret scalar with Feldman commitments.
//
// The secret is a Grumpkin scalar `sk` (1 <= sk < n, n = the Grumpkin group order, prime) and the
// registered key is PK = sk*G. A share set is Shamir over F_n: f(x) = sk + a_1 x + ... + a_{t-1} x^{t-1},
// share i = f(i). Each share carries the Feldman commitments C_j = a_j*G (C_0 = PK), so any holder
// can check their share against the on-chain key without learning anything (f(i)*G must equal
// sum_j C_j i^j), and combining checks the result against PK before anything is written.
//
// Pure functions; the CLI (scripts/noir-key.ts) does the file I/O. Nothing here logs a secret.
import { randomBytes } from "node:crypto";
import { keccak256, stringToHex, toHex } from "viem";
import { GRUMPKIN_G, GRUMPKIN_ORDER, isOnCurve, pointAdd, scalarMul, type GrumpkinPoint } from "@varada/sdk/noir";

export const KEY_FORMAT = "varada-noir-key/v1";
export const SHARE_FORMAT = "varada-noir-key-share/v1";
export const SHARE_SCHEME = "shamir-feldman/grumpkin-order";

/** The label of the key registered at the Base deploy (DeployBase.s.sol DEFAULT_KEY_CUSTODY). */
export const BASE_L0_LABEL = "varada base L0 keeper key 2026-11-14";

/**
 * Custody tag passed to `NoirVotingScheme.addKey(x, y, custody)` and emitted by `KeyAdded`:
 * keccak256 of the UTF-8 label, exactly Solidity's `keccak256("<label>")`. Label convention:
 * `varada <chain> <L0|L1|L2> <holder> key <YYYY-MM-DD>[ <t>-of-<n>]`.
 */
export function custodyTag(label: string): `0x${string}` {
  if (!label.trim()) throw new Error("custody label is empty");
  return keccak256(stringToHex(label));
}

export interface KeyFile {
  format: typeof KEY_FORMAT;
  curve: "grumpkin";
  label: string;
  custody: `0x${string}`;
  sk: `0x${string}`;
  pk: { x: `0x${string}`; y: `0x${string}` };
  createdAt: string;
}

export interface ShareFile {
  format: typeof SHARE_FORMAT;
  scheme: typeof SHARE_SCHEME;
  threshold: number;
  shares: number;
  index: number;
  share: `0x${string}`;
  pk: { x: `0x${string}`; y: `0x${string}` };
  label: string;
  custody: `0x${string}`;
  commitments: { x: `0x${string}`; y: `0x${string}` }[];
  /** keccak256 of the commitments: all shares of one split carry the same id. */
  setId: `0x${string}`;
  createdAt: string;
}

const hex32 = (v: bigint) => toHex(v, { size: 32 });
const pointJson = (p: GrumpkinPoint) => ({ x: hex32(p.x), y: hex32(p.y) });
const modN = (a: bigint) => ((a % GRUMPKIN_ORDER) + GRUMPKIN_ORDER) % GRUMPKIN_ORDER;

/** Uniform scalar in [1, n): 48 random bytes reduced, as the SDK's randomScalar. */
export function randomSecretScalar(rand: (n: number) => Uint8Array = randomBytes): bigint {
  let v = 0n;
  for (const b of rand(48)) v = (v << 8n) | BigInt(b);
  return (v % (GRUMPKIN_ORDER - 1n)) + 1n;
}

function invN(a: bigint): bigint {
  let [t, nt, r, nr] = [0n, 1n, GRUMPKIN_ORDER, modN(a)];
  while (nr) {
    const q = r / nr;
    [t, nt] = [nt, t - q * nt];
    [r, nr] = [nr, r - q * nr];
  }
  if (r !== 1n) throw new Error("not invertible");
  return modN(t);
}

function parseScalar(v: unknown, what: string): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v.trim())) return BigInt(v.trim());
  if (typeof v === "string" && /^[0-9a-fA-F]{64}$/.test(v.trim())) return BigInt(`0x${v.trim()}`);
  throw new Error(`${what} is not a number`);
}

function checkSk(sk: bigint): bigint {
  if (sk <= 0n || sk >= GRUMPKIN_ORDER) throw new Error("secret key is out of range [1, Grumpkin order)");
  return sk;
}

export function newKeyFile(label: string, sk: bigint = randomSecretScalar(), now = new Date()): KeyFile {
  checkSk(sk);
  return {
    format: KEY_FORMAT,
    curve: "grumpkin",
    label,
    custody: custodyTag(label),
    sk: hex32(sk),
    pk: pointJson(scalarMul(sk)),
    createdAt: now.toISOString(),
  };
}

export interface ParsedKey {
  sk: bigint;
  pk: GrumpkinPoint;
  label?: string;
  /** Fields the file named for the public key, when it had one (checked against sk*G). */
  filePk?: GrumpkinPoint;
}

const SK_FIELDS = ["sk", "secretKey", "secret", "privateKey", "decryptorKey", "noirDecryptorKey", "key"];

/**
 * Reads a decryptor key file: this tool's v1 JSON, or an older JSON with the scalar under one of
 * SK_FIELDS and the public key as {pk:{x,y}} / {publicKey:{x,y}} / {pkX,pkY} / {x,y}, or a bare
 * hex/decimal scalar. A stated public key must equal sk*G.
 */
export function parseKeyFile(text: string): ParsedKey {
  const t = text.trim();
  let obj: Record<string, unknown> | undefined;
  try {
    const j = JSON.parse(t);
    if (j && typeof j === "object") obj = j as Record<string, unknown>;
    else if (typeof j === "string" || typeof j === "number") return finish(parseScalar(j, "key"));
  } catch {
    return finish(parseScalar(t, "key"));
  }
  if (!obj) throw new Error("key file is empty");
  const field = SK_FIELDS.find((k) => obj![k] !== undefined && typeof obj![k] !== "object");
  if (!field) throw new Error(`key file has no secret scalar (looked for ${SK_FIELDS.join(", ")})`);
  const sk = parseScalar(obj[field], field);
  const pkObj = (obj.pk ?? obj.publicKey) as Record<string, unknown> | undefined;
  let filePk: GrumpkinPoint | undefined;
  if (pkObj && typeof pkObj === "object" && pkObj.x !== undefined) filePk = { x: parseScalar(pkObj.x, "pk.x"), y: parseScalar(pkObj.y, "pk.y") };
  else if (obj.pkX !== undefined) filePk = { x: parseScalar(obj.pkX, "pkX"), y: parseScalar(obj.pkY, "pkY") };
  else if (obj.x !== undefined && obj.y !== undefined) filePk = { x: parseScalar(obj.x, "x"), y: parseScalar(obj.y, "y") };
  return finish(sk, filePk, typeof obj.label === "string" ? obj.label : undefined);

  function finish(s: bigint, fp?: GrumpkinPoint, label?: string): ParsedKey {
    checkSk(s);
    const pk = scalarMul(s);
    if (fp && (fp.x !== pk.x || fp.y !== pk.y)) throw new Error("the key file's public key is not sk*G");
    return { sk: s, pk, label, filePk: fp };
  }
}

/** Shamir t-of-n split of sk with Feldman commitments. */
export function splitKey(
  key: { sk: bigint; label: string },
  { threshold = 2, shares = 3, rand = randomBytes, now = new Date() }: { threshold?: number; shares?: number; rand?: (n: number) => Uint8Array; now?: Date } = {},
): ShareFile[] {
  checkSk(key.sk);
  if (!Number.isInteger(threshold) || threshold < 2) throw new Error("threshold must be at least 2");
  if (!Number.isInteger(shares) || shares < threshold || shares > 255) throw new Error("shares must be between threshold and 255");
  const coeffs = [key.sk];
  for (let j = 1; j < threshold; j++) coeffs.push(randomSecretScalar(rand));
  const commitments = coeffs.map((a) => pointJson(scalarMul(a)));
  const setId = keccak256(`0x${commitments.map((c) => c.x.slice(2) + c.y.slice(2)).join("")}`);
  const pk = commitments[0]!;
  const custody = custodyTag(key.label);
  const out: ShareFile[] = [];
  for (let i = 1; i <= shares; i++) {
    let y = 0n;
    for (let j = coeffs.length - 1; j >= 0; j--) y = modN(y * BigInt(i) + coeffs[j]!);
    out.push({
      format: SHARE_FORMAT,
      scheme: SHARE_SCHEME,
      threshold,
      shares,
      index: i,
      share: hex32(y),
      pk,
      label: key.label,
      custody,
      commitments,
      setId,
      createdAt: now.toISOString(),
    });
  }
  // Never hand out shares that do not verify.
  out.forEach(verifyShare);
  return out;
}

function pointOf(p: { x: string; y: string }): GrumpkinPoint {
  const q = { x: BigInt(p.x), y: BigInt(p.y) };
  if (!isOnCurve(q)) throw new Error("commitment is not on Grumpkin");
  return q;
}

/** Checks one share against its commitments and its set id. Throws when it does not verify. */
export function verifyShare(s: ShareFile): void {
  if (s.format !== SHARE_FORMAT || s.scheme !== SHARE_SCHEME) throw new Error("not a varada Noir key share");
  if (s.commitments.length !== s.threshold) throw new Error("commitment count differs from the threshold");
  if (!(s.index >= 1 && s.index <= s.shares)) throw new Error("share index out of range");
  const setId = keccak256(`0x${s.commitments.map((c) => c.x.slice(2) + c.y.slice(2)).join("")}`);
  if (setId !== s.setId) throw new Error("set id does not match the commitments");
  if (s.commitments[0]!.x !== s.pk.x || s.commitments[0]!.y !== s.pk.y) throw new Error("first commitment is not the public key");
  const value = BigInt(s.share);
  if (value >= GRUMPKIN_ORDER) throw new Error("share value out of range");
  let expected: GrumpkinPoint | null = null;
  let power = 1n;
  for (const c of s.commitments) {
    const term = scalarMul(power, pointOf(c));
    expected = expected ? pointAdd(expected, term) : term;
    power = modN(power * BigInt(s.index));
  }
  const got = value === 0n ? null : scalarMul(value, GRUMPKIN_G);
  if (!expected || !got || expected.x !== got.x || expected.y !== got.y) throw new Error(`share ${s.index} does not match the commitments`);
}

/** Lagrange interpolation at 0 of at least `threshold` distinct verified shares of one set. */
export function combineShares(list: ShareFile[]): { sk: bigint; pk: GrumpkinPoint; label: string } {
  if (list.length === 0) throw new Error("no shares");
  const first = list[0]!;
  for (const s of list) {
    verifyShare(s);
    if (s.setId !== first.setId) throw new Error("shares come from different splits");
  }
  const byIndex = new Map(list.map((s) => [s.index, s]));
  if (byIndex.size < first.threshold) throw new Error(`need ${first.threshold} distinct shares, got ${byIndex.size}`);
  const use = [...byIndex.values()].slice(0, first.threshold);
  let sk = 0n;
  for (const a of use) {
    let num = 1n;
    let den = 1n;
    for (const b of use) {
      if (a.index === b.index) continue;
      num = modN(num * BigInt(-b.index));
      den = modN(den * BigInt(a.index - b.index));
    }
    sk = modN(sk + BigInt(a.share) * num * invN(den));
  }
  const pk = scalarMul(checkSk(sk));
  if (hex32(pk.x) !== first.pk.x || hex32(pk.y) !== first.pk.y) throw new Error("combined key does not match the public key");
  return { sk, pk, label: first.label };
}

/** `addKey(x, y, custody)` / `setDefaultKey(id)` arguments for the owner (cast send …). */
export function ownerCalls(pk: GrumpkinPoint, custody: `0x${string}`, scheme: string, nextKeyId?: number): string[] {
  const id = nextKeyId === undefined ? "<new key id: keyCount() after addKey>" : String(nextKeyId);
  return [
    `cast send ${scheme} 'addKey(uint256,uint256,bytes32)' ${hex32(pk.x)} ${hex32(pk.y)} ${custody}`,
    `cast send ${scheme} 'setDefaultKey(uint32)' ${id}`,
  ];
}

export const pointHex = pointJson;
