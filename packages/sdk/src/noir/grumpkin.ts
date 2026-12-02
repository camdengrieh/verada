// Grumpkin (y^2 = x^3 - 17 over the BN254 scalar field), affine BigInt arithmetic. Not constant
// time: fine for a browser building its own ballot and for tests; the keeper's secret-key use is
// inside the circuit (noir_js / bb), except `decryptBallot`, which runs on the keeper host.
import { FIELD_MODULUS, GRUMPKIN_ORDER, inv, mod } from "./field.js";

export interface GrumpkinPoint {
  x: bigint;
  y: bigint;
}

/** Noir's `fixed_base_scalar_mul` generator. */
export const GRUMPKIN_G: GrumpkinPoint = { x: 1n, y: 17631683881184975370165255887551781615748388533673675138860n };

/** `NoirVotingScheme._onCurve`: canonical coordinates on the curve (never the point at infinity). */
export function isOnCurve(p: GrumpkinPoint): boolean {
  if (p.x < 0n || p.y < 0n || p.x >= FIELD_MODULUS || p.y >= FIELD_MODULUS) return false;
  return mod(p.y * p.y) === mod(p.x * p.x * p.x - 17n);
}

/** `null` is the point at infinity. */
export function pointAdd(p: GrumpkinPoint | null, q: GrumpkinPoint | null): GrumpkinPoint | null {
  if (!p) return q;
  if (!q) return p;
  let l: bigint;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null;
    l = mod(3n * p.x * p.x * inv(2n * p.y));
  } else {
    l = mod((q.y - p.y) * inv(q.x - p.x));
  }
  const x = mod(l * l - p.x - q.x);
  return { x, y: mod(l * (p.x - x) - p.y) };
}

/** `k * P` (double and add). Throws when the result is the point at infinity. */
export function scalarMul(k: bigint, p: GrumpkinPoint = GRUMPKIN_G): GrumpkinPoint {
  let acc: GrumpkinPoint | null = null;
  let d: GrumpkinPoint | null = p;
  for (let s = mod(k, GRUMPKIN_ORDER); s > 0n; s >>= 1n) {
    if (s & 1n) acc = pointAdd(acc, d);
    d = pointAdd(d, d);
  }
  if (!acc) throw new RangeError("scalar multiple is the point at infinity");
  return acc;
}

/** A uniformly random non-zero scalar below the Grumpkin order (48 random bytes, reduced). */
export function randomScalar(): bigint {
  const bytes = new Uint8Array(48);
  globalThis.crypto.getRandomValues(bytes);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return mod(v, GRUMPKIN_ORDER - 1n) + 1n;
}
