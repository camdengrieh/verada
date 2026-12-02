/** BN254 scalar field `r` (the Grumpkin base field; Noir's `Field`). */
export const FIELD_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

/** Grumpkin group order (the BN254 base field). Decryptor and ephemeral scalars live below it. */
export const GRUMPKIN_ORDER = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;

export const TWO_POW_64 = 1n << 64n;
const MASK_128 = (1n << 128n) - 1n;

export function mod(a: bigint, m: bigint = FIELD_MODULUS): bigint {
  const r = a % m;
  return r < 0n ? r + m : r;
}

/** Modular inverse in `r` (extended Euclid). `inv(0)` throws. */
export function inv(a: bigint, m: bigint = FIELD_MODULUS): bigint {
  let [t, nt, r, nr] = [0n, 1n, m, mod(a, m)];
  if (nr === 0n) throw new RangeError("inverse of zero");
  while (nr !== 0n) {
    const q = r / nr;
    [t, nt] = [nt, t - q * nt];
    [r, nr] = [nr, r - q * nr];
  }
  return mod(t, m);
}

export function isField(v: bigint): boolean {
  return v >= 0n && v < FIELD_MODULUS;
}

/** `EmbeddedCurveScalar { lo, hi }` limbs of a scalar (128-bit halves). */
export function splitScalar(s: bigint): { lo: bigint; hi: bigint } {
  if (s < 0n || s >= 1n << 256n) throw new RangeError("scalar out of range");
  return { lo: s & MASK_128, hi: s >> 128n };
}

/** `0x`-prefixed minimal hex, the format noir_js accepts for `Field` inputs. */
export function toFieldHex(v: bigint | number | string): `0x${string}` {
  return `0x${BigInt(v).toString(16)}`;
}

/** 32-byte big-endian hex (a `bytes32` / public input word). */
export function toWord(v: bigint | number): `0x${string}` {
  return `0x${BigInt(v).toString(16).padStart(64, "0")}`;
}
