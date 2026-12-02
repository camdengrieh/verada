//! Design A (measured alternative, not the chosen design): a 32-option exponential-ElGamal
//! ballot on Grumpkin with its validity proof, as an on-chain homomorphic tally would need.
//!
//! Ciphertext: `C1 = r*G` shared by all options and `C2_i = m_i*G + r*H_i` with one key `H_i`
//! per option (one key would leak `C2_i - C2_j = (m_i - m_j)*G`), `m_i = w` for the chosen
//! option and 0 elsewhere. Proven: one-hot choice below `option_count`, the public weight `w`
//! (from the governor), the key set commitment (output), and well-formed ciphertexts.
//! `voter` and `poll_id` are public inputs only, which binds the proof to them through the
//! transcript (re-using it for another sender or poll fails verification).
//! The 66 ciphertext coordinates are public outputs.

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul,
};
use varada_voting::{MAX_OPTIONS, point, sponge};

global DOM_KEYS: Field = 10;

fn main(
    poll_id: pub Field,
    voter: pub Field,
    weight: pub u64,
    option_count: pub u32,
    keys: [EmbeddedCurvePoint; MAX_OPTIONS],
    r_lo: Field,
    r_hi: Field,
    choice: u32,
) -> pub (Field, EmbeddedCurvePoint, [EmbeddedCurvePoint; MAX_OPTIONS]) {
    assert(option_count <= MAX_OPTIONS);
    assert(choice < option_count);
    // `poll_id` and `voter` are bound through the transcript; keep them as circuit inputs.
    assert(poll_id * 0 == voter * 0);

    let mut flat: [Field; 2 * MAX_OPTIONS] = [0; 2 * MAX_OPTIONS];
    for i in 0..MAX_OPTIONS {
        flat[2 * i] = keys[i].x;
        flat[2 * i + 1] = keys[i].y;
    }
    // Public output; the contract compares it with the registered key set.
    let keys_commitment = sponge(DOM_KEYS, flat);

    let r = EmbeddedCurveScalar { lo: r_lo, hi: r_hi };
    let c1 = fixed_base_scalar_mul(r);
    let wg = fixed_base_scalar_mul(EmbeddedCurveScalar { lo: weight as Field, hi: 0 });
    let mut c2: [EmbeddedCurvePoint; MAX_OPTIONS] = [point(0, 0); MAX_OPTIONS];
    for i in 0..MAX_OPTIONS {
        let rh = multi_scalar_mul([keys[i]], [r]);
        let with_vote = rh + wg;
        c2[i] = if i == choice { with_vote } else { rh };
    }
    (keys_commitment, c1, c2)
}

#[test]
fn test_elgamal_ballot_decrypts() {
    let mut keys = [point(0, 0); MAX_OPTIONS];
    let mut sks = [EmbeddedCurveScalar { lo: 0, hi: 0 }; MAX_OPTIONS];
    let mut flat: [Field; 2 * MAX_OPTIONS] = [0; 2 * MAX_OPTIONS];
    for i in 0..MAX_OPTIONS {
        sks[i] = EmbeddedCurveScalar { lo: 1000 + i as Field, hi: 0 };
        keys[i] = fixed_base_scalar_mul(sks[i]);
        flat[2 * i] = keys[i].x;
        flat[2 * i + 1] = keys[i].y;
    }
    let (kc, c1, c2) = main(1, 2, 9, 32, keys, 777, 3, 5);
    assert(kc == sponge(DOM_KEYS, flat));
    let wg = fixed_base_scalar_mul(EmbeddedCurveScalar { lo: 9, hi: 0 });
    // m_5 * G = C2_5 - sk_5 * C1
    let s5 = multi_scalar_mul([c1], [sks[5]]);
    assert(c2[5] == s5 + wg);
    let s4 = multi_scalar_mul([c1], [sks[4]]);
    assert(c2[4] == s4);
}
