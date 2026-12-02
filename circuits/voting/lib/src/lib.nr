//! Shared primitives of the Varada Noir voting scheme (design C in
//! docs/design/noir-voting-scheme.md): ballots are a Grumpkin ECDH to the poll's decryptor key
//! plus a Poseidon2 keystream bound to the poll and the voter; the chain keeps a Poseidon2 hash
//! chain of every accepted ballot; the tally circuit decrypts and sums exactly that chain.
//!
//! Everything here is mirrored by `NoirVotingScheme.sol` (field and curve checks, hash chain) and
//! by the browser/keeper code (`encrypt`, `chain_step`), so a change here is a format change.

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul,
};
use std::hash::poseidon2_permutation;

/// Largest option count of a poll (`IVotingScheme.MAX_OPTIONS`).
pub global MAX_OPTIONS: u32 = 32;
/// Winner index of an outcome poll in which no option qualifies (`NO_WINNER`).
pub global NO_WINNER: u8 = 255;

/// Sponge domains. Each hash is `sponge(domain, inputs)` with the domain and the input length in
/// the capacity element, so hashes of different kinds or lengths never collide.
pub global DOM_KEY: Field = 1;

pub global DOM_STATE: Field = 3;
pub global DOM_SALT: Field = 5;

global TWO_POW_64: Field = 18446744073709551616;

/// Poseidon2 sponge over the BN254 scalar field (t = 4, rate 3, capacity 1): the capacity
/// element starts as `domain * 2^64 + N`; inputs are added three at a time, each full or final
/// partial chunk followed by one permutation; the output is `state[0]`.
pub fn sponge<let N: u32>(domain: Field, input: [Field; N]) -> Field {
    let mut state: [Field; 4] = [0; 4];
    state[3] = domain * TWO_POW_64 + (N as Field);
    for k in 0..N {
        state[k % 3] += input[k];
        if k % 3 == 2 {
            state = poseidon2_permutation(state);
        }
    }
    if N % 3 != 0 {
        state = poseidon2_permutation(state);
    }
    state[0]
}

/// A ballot as the chain recorded it: the voter (`msg.sender`), the weight the governor returned,
/// the voter's ephemeral key `E = e*G` and the ciphertext `c = choice + keystream`.
pub struct Ballot {
    pub voter: Field,
    pub weight: u64,
    pub ex: Field,
    pub ey: Field,
    pub c: Field,
}

impl Ballot {
    /// A padding slot of a batch: never hashed or counted, but its point must be on the curve
    /// because the ECDH is computed for every slot.
    pub fn padding() -> Self {
        let g = generator();
        Ballot { voter: 0, weight: 0, ex: g.x, ey: g.y, c: 0 }
    }
}

pub fn point(x: Field, y: Field) -> EmbeddedCurvePoint {
    EmbeddedCurvePoint { x, y }
}

pub fn generator() -> EmbeddedCurvePoint {
    fixed_base_scalar_mul(EmbeddedCurveScalar { lo: 1, hi: 0 })
}

/// Keystream of a ballot: binds the ECDH secret to the poll and to the voter, so a ballot copied
/// by another sender, or into another poll, decrypts to a random field element (an invalid
/// option, counted as nothing).
pub fn keystream(shared: EmbeddedCurvePoint, poll_id: Field, voter: Field) -> Field {
    sponge(DOM_KEY, [shared.x, shared.y, poll_id, voter])
}

/// Capacity elements of the two chain compressions (`domain * 2^64 + 3`).
pub global CHAIN_CAP_1: Field = 2 * 18446744073709551616 + 3;
pub global CHAIN_CAP_2: Field = 4 * 18446744073709551616 + 3;

/// `poseidon2_permutation([a, b, c, cap])[0]`: a 3-to-1 compression. On chain this is
/// `LibPoseidon2Yul.poseidon2_core(a, b, c, cap)`, which returns only lane 0, so the chain step
/// is built from two of these instead of a rate-3 sponge (whose second block needs all lanes).
pub fn compress3(a: Field, b: Field, c: Field, cap: Field) -> Field {
    poseidon2_permutation([a, b, c, cap])[0]
}

/// One step of the poll's ballot hash chain (`NoirVotingScheme._chainStep`):
/// `h = P(prev, voter * 2^64 + weight, ex, CAP_1)[0]`, `next = P(h, ey, c, CAP_2)[0]`. The
/// packing is injective because `weight < 2^64` (u64) and the contract only records addresses.
pub fn chain_step(prev: Field, b: Ballot) -> Field {
    let vw = b.voter * TWO_POW_64 + (b.weight as Field);
    compress3(compress3(prev, vw, b.ex, CHAIN_CAP_1), b.ey, b.c, CHAIN_CAP_2)
}

#[test]
fn test_chain_step_vector() {
    // Cross-checked by NoirVotingScheme tests (`test_chainStepMatchesNoir`).
    let b = Ballot { voter: 0xa11ce, weight: 1000, ex: 1, ey: 2, c: 3 };
    println(chain_step(42, b));
}

/// Commitment to the running counts between batches. The salt hides low-entropy counts.
pub fn state_commitment(counts: [Field; MAX_OPTIONS], valid: Field, salt: Field) -> Field {
    let mut input: [Field; MAX_OPTIONS + 2] = [0; MAX_OPTIONS + 2];
    for i in 0..MAX_OPTIONS {
        input[i] = counts[i];
    }
    input[MAX_OPTIONS] = valid;
    input[MAX_OPTIONS + 1] = salt;
    sponge(DOM_STATE, input)
}

/// Decryptor side: the plaintext option of `b` (any field element; only `0 .. optionCount-1`
/// counts).
pub fn decrypt(sk: EmbeddedCurveScalar, b: Ballot, poll_id: Field) -> Field {
    let shared = multi_scalar_mul([point(b.ex, b.ey)], [sk]);
    b.c - keystream(shared, poll_id, b.voter)
}

/// Voter side (browser, via noir_js `execute`, and tests): `(E.x, E.y, c)` for `choice` with the
/// ephemeral scalar `e`.
pub fn encrypt(
    e: EmbeddedCurveScalar,
    pk: EmbeddedCurvePoint,
    poll_id: Field,
    voter: Field,
    choice: Field,
) -> (Field, Field, Field) {
    let eph = fixed_base_scalar_mul(e);
    let shared = multi_scalar_mul([pk], [e]);
    (eph.x, eph.y, choice + keystream(shared, poll_id, voter))
}

/// `hits[i] = (m == i) && i < option_count`; `any` is whether `m` is a valid option.
pub fn one_hot(m: Field, option_count: u32) -> ([bool; MAX_OPTIONS], bool) {
    let mut hits = [false; MAX_OPTIONS];
    let mut any = false;
    for i in 0..MAX_OPTIONS {
        let hit = (m == i as Field) & (i < option_count);
        hits[i] = hit;
        any = any | hit;
    }
    (hits, any)
}

/// Strict running argmax from a zero best (ties to the lowest index, all-zero gives
/// `NO_WINNER`), then `NO_WINNER` unless the best is at least `min_weight` and at least
/// `min_ballots` counted ballots chose a valid option. Mirrors `ZamaVotingScheme._requestOutcome`
/// with the scheme passing `min_ballots = 0` where Zama skips the encrypted quorum check.
pub fn winner_of(
    counts: [u64; MAX_OPTIONS],
    option_count: u32,
    valid: u32,
    min_weight: u64,
    min_ballots: u32,
) -> u8 {
    let mut best: u64 = 0;
    let mut index: u8 = NO_WINNER;
    for i in 0..MAX_OPTIONS {
        let higher = (i < option_count) & (counts[i] > best);
        if higher {
            best = counts[i];
            index = i as u8;
        }
    }
    let ok = (best >= min_weight) & (valid >= min_ballots);
    if ok {
        index
    } else {
        NO_WINNER
    }
}

// ---- tests

#[test]
fn test_encrypt_decrypt_roundtrip() {
    let sk = EmbeddedCurveScalar { lo: 0x1234567890abcdef, hi: 0x42 };
    let pk = fixed_base_scalar_mul(sk);
    let e = EmbeddedCurveScalar { lo: 0xdeadbeef, hi: 0x7 };
    let (ex, ey, c) = encrypt(e, pk, 99, 0xabc, 17);
    let b = Ballot { voter: 0xabc, weight: 5, ex, ey, c };
    assert(decrypt(sk, b, 99) == 17);
}

#[test]
fn test_copied_ballot_is_garbage() {
    let sk = EmbeddedCurveScalar { lo: 77, hi: 3 };
    let pk = fixed_base_scalar_mul(sk);
    let e = EmbeddedCurveScalar { lo: 5555, hi: 0 };
    let (ex, ey, c) = encrypt(e, pk, 1, 0xa11ce, 3);
    // Same ciphertext sent by another voter, or replayed into another poll.
    let other_voter = decrypt(sk, Ballot { voter: 0xb0b, weight: 1, ex, ey, c }, 1);
    let other_poll = decrypt(sk, Ballot { voter: 0xa11ce, weight: 1, ex, ey, c }, 2);
    let (_, any1) = one_hot(other_voter, 32);
    let (_, any2) = one_hot(other_poll, 32);
    assert(!any1);
    assert(!any2);
}

#[test]
fn test_one_hot_range() {
    let (h, any) = one_hot(4, 5);
    assert(any & h[4]);
    let (_, any) = one_hot(5, 5);
    assert(!any);
    let (_, any) = one_hot(-1, 32);
    assert(!any);
}

#[test]
fn test_winner_rules() {
    let mut c = [0; MAX_OPTIONS];
    assert(winner_of(c, 4, 0, 0, 0) == NO_WINNER);
    c[1] = 10;
    c[2] = 10;
    assert(winner_of(c, 4, 2, 0, 0) == 1); // tie -> lowest index
    assert(winner_of(c, 4, 2, 11, 0) == NO_WINNER); // below min weight
    assert(winner_of(c, 4, 2, 10, 3) == NO_WINNER); // too few counted valid ballots
    assert(winner_of(c, 4, 3, 10, 3) == 1);
    c[5] = 99; // outside option_count: ignored
    assert(winner_of(c, 4, 3, 0, 0) == 1);
}

#[test]
fn test_sponge_domains_differ() {
    assert(sponge(DOM_KEY, [1, 2]) != sponge(DOM_STATE, [1, 2]));
    assert(sponge(DOM_KEY, [1, 2]) != sponge(DOM_KEY, [1, 2, 0]));
}
