// Barretenberg's Poseidon2 permutation over BN254 (t = 4), as Noir's
// `std::hash::poseidon2_permutation` and the vendored `LibPoseidon2Yul.poseidon2_core` compute it,
// plus the sponge and chain helpers of `circuits/voting/lib`.
import { FIELD_MODULUS as P, TWO_POW_64, mod } from "./field.js";
import { POSEIDON2_FULL_RC, POSEIDON2_INTERNAL_DIAG, POSEIDON2_PARTIAL_RC } from "./poseidon2-constants.js";

export type Poseidon2State = [bigint, bigint, bigint, bigint];

const sbox = (x: bigint): bigint => {
  const x2 = (x * x) % P;
  return (((x2 * x2) % P) * x) % P;
};

/** External matrix `M_E` (Poseidon2 paper's M4, as in Barretenberg). */
function external(s: Poseidon2State): void {
  const t0 = s[0] + s[1];
  const t1 = s[2] + s[3];
  const t2 = (2n * s[1] + t1) % P;
  const t3 = (2n * s[3] + t0) % P;
  const t4 = (4n * t1 + t3) % P;
  const t5 = (4n * t0 + t2) % P;
  s[0] = (t3 + t5) % P;
  s[1] = t5;
  s[2] = (t2 + t4) % P;
  s[3] = t4;
}

function internal(s: Poseidon2State): void {
  const sum = (s[0] + s[1] + s[2] + s[3]) % P;
  for (let i = 0; i < 4; i++) s[i] = (s[i]! * POSEIDON2_INTERNAL_DIAG[i]! + sum) % P;
}

/** The full permutation (all four lanes). Inputs are reduced mod `r`. */
export function poseidon2Permutation(input: readonly [bigint, bigint, bigint, bigint]): Poseidon2State {
  const s: Poseidon2State = [mod(input[0]), mod(input[1]), mod(input[2]), mod(input[3])];
  external(s);
  for (let r = 0; r < 4; r++) {
    const rc = POSEIDON2_FULL_RC[r]!;
    for (let i = 0; i < 4; i++) s[i] = sbox((s[i]! + rc[i]!) % P);
    external(s);
  }
  for (const rc of POSEIDON2_PARTIAL_RC) {
    s[0] = sbox((s[0] + rc) % P);
    internal(s);
  }
  for (let r = 4; r < 8; r++) {
    const rc = POSEIDON2_FULL_RC[r]!;
    for (let i = 0; i < 4; i++) s[i] = sbox((s[i]! + rc[i]!) % P);
    external(s);
  }
  return s;
}

/** `lib::sponge(domain, input)`: rate 3, capacity `domain * 2^64 + N`, output `state[0]`. */
export function sponge(domain: bigint, input: readonly bigint[]): bigint {
  let state: Poseidon2State = [0n, 0n, 0n, mod(domain * TWO_POW_64 + BigInt(input.length))];
  for (let k = 0; k < input.length; k++) {
    state[k % 3] = mod(state[k % 3]! + input[k]!);
    if (k % 3 === 2) state = poseidon2Permutation(state);
  }
  if (input.length % 3 !== 0) state = poseidon2Permutation(state);
  return state[0];
}

/** `lib::compress3(a, b, c, cap)` = `poseidon2_permutation([a, b, c, cap])[0]`. */
export function compress3(a: bigint, b: bigint, c: bigint, cap: bigint): bigint {
  return poseidon2Permutation([a, b, c, cap])[0];
}
