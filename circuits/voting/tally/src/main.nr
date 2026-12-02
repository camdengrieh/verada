//! Batch tally of one poll of `NoirVotingScheme` (design C, docs/design/noir-voting-scheme.md).
//!
//! The decryptor proves, for the next `count <= B` ballots of the poll's on-chain hash chain
//! (starting at `chain_in`), that it decrypted each with the secret key of the poll's public key
//! `pk` and added each valid choice's weight to the running counts. Between batches the counts
//! stay hidden behind a salted commitment (`state_in` -> `state_out`; 0 is the empty state). The
//! final batch (`finalize`) reveals either every count (tally poll) or only the winner (outcome
//! poll, `outcome`); the contract checks that `chain_out` is the poll's last chain value.
//!
//! Results are return values (public outputs), so the prover never has to know them up front:
//! `(chain_out, state_out, counts_out, winner)`. `counts_out` is all zeros and `winner` is
//! `NO_WINNER` unless revealed.
//!
//! Every ballot the contract accepts can be processed: points are checked on the curve and all
//! values are canonical field elements on chain, and any decrypted value is either a valid option
//! (counted) or not (ignored, like an out-of-range Zama ballot).

use std::embedded_curve_ops::{EmbeddedCurveScalar, fixed_base_scalar_mul};
use varada_voting::{
    Ballot, chain_step, decrypt, DOM_SALT, MAX_OPTIONS, NO_WINNER, one_hot, sponge, state_commitment,
    winner_of,
};

/// Ballots per proof. Changing it changes the circuit (and the verifier contract).
global B: u32 = 32;

fn main(
    // ---- public: poll parameters (from the contract's poll record)
    poll_id: pub Field,
    pk_x: pub Field,
    pk_y: pub Field,
    option_count: pub u32,
    outcome: pub bool,
    min_counted: pub u64,
    min_weight: pub u64,
    min_ballots: pub u32,
    // ---- public: batch position (from the contract's tally cursor)
    chain_in: pub Field,
    count: pub u32,
    state_in: pub Field,
    finalize: pub bool,
    // ---- private
    sk_lo: Field,
    sk_hi: Field,
    ballots: [Ballot; B],
    counts_in: [u64; MAX_OPTIONS],
    valid_in: u32,
) -> pub (Field, Field, [u64; MAX_OPTIONS], u8) {
    assert((option_count >= 2) & (option_count <= MAX_OPTIONS));
    assert(count <= B);

    // The decryptor key of the poll.
    let sk = EmbeddedCurveScalar { lo: sk_lo, hi: sk_hi };
    let pk = fixed_base_scalar_mul(sk);
    assert((pk.x == pk_x) & (pk.y == pk_y));
    // The state salt is derived from the key and the poll, so whoever holds the key can continue
    // a partly tallied poll, and nobody can pick a salt.
    let salt = sponge(DOM_SALT, [sk_lo, sk_hi, poll_id]);

    // Running state: 0 is the empty state of a poll's first batch.
    let mut counts: [Field; MAX_OPTIONS] = [0; MAX_OPTIONS];
    let mut valid: Field = valid_in as Field;
    if state_in == 0 {
        assert(valid_in == 0);
        for i in 0..MAX_OPTIONS {
            assert(counts_in[i] == 0);
        }
    } else {
        for i in 0..MAX_OPTIONS {
            counts[i] = counts_in[i] as Field;
        }
        assert(state_commitment(counts, valid, salt) == state_in);
    }

    let mut chain = chain_in;
    for k in 0..B {
        let b = ballots[k];
        let active = k < count;
        let m = decrypt(sk, b, poll_id);
        let (hits, any) = one_hot(m, option_count);
        let w = b.weight as Field;
        if active {
            chain = chain_step(chain, b);
            for i in 0..MAX_OPTIONS {
                counts[i] += (hits[i] as Field) * w;
            }
            if any & (b.weight >= min_counted) {
                valid += 1;
            }
        }
    }

    // Counts stay below 2^64 (weights are at most 2^40 - 1 and a poll has far fewer than 2^24
    // ballots); the range checks make the u64 casts exact.
    let mut final_counts: [u64; MAX_OPTIONS] = [0; MAX_OPTIONS];
    for i in 0..MAX_OPTIONS {
        counts[i].assert_max_bit_size::<64>();
        final_counts[i] = counts[i] as u64;
    }
    valid.assert_max_bit_size::<32>();
    let valid_count = valid as u32;

    let mut state_out = 0;
    let mut counts_out = [0; MAX_OPTIONS];
    let mut winner = NO_WINNER;
    if !finalize {
        state_out = state_commitment(counts, valid, salt);
    } else if outcome {
        winner = winner_of(final_counts, option_count, valid_count, min_weight, min_ballots);
    } else {
        counts_out = final_counts;
    }
    (chain, state_out, counts_out, winner)
}

// ---- tests (nargo test): build ballots with the library's `encrypt`.

use std::embedded_curve_ops::EmbeddedCurvePoint;
use varada_voting::encrypt;

global TEST_SK: EmbeddedCurveScalar = EmbeddedCurveScalar { lo: 0x5eed5eed5eed, hi: 0x1 };

fn test_ballot(
    pk: EmbeddedCurvePoint,
    poll: Field,
    voter: Field,
    weight: u64,
    choice: Field,
    seed: Field,
) -> Ballot {
    let (ex, ey, c) = encrypt(EmbeddedCurveScalar { lo: seed, hi: 0 }, pk, poll, voter, choice);
    Ballot { voter, weight, ex, ey, c }
}

fn padded<let N: u32>(bs: [Ballot; N]) -> [Ballot; B] {
    let mut out = [Ballot::padding(); B];
    for i in 0..N {
        out[i] = bs[i];
    }
    out
}

fn chain_of<let N: u32>(seed: Field, bs: [Ballot; N]) -> Field {
    let mut h = seed;
    for i in 0..N {
        h = chain_step(h, bs[i]);
    }
    h
}

#[test]
fn test_single_batch_tally() {
    let poll = 1234;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [
        test_ballot(pk, poll, 0xa1, 100, 2, 11),
        test_ballot(pk, poll, 0xa2, 50, 0, 12),
        test_ballot(pk, poll, 0xa3, 7, 2, 13),
        test_ballot(pk, poll, 0xa4, 9, 31, 14), // out of range for 4 options: ignored
    ];
    let (chain, state, counts, winner) = main(
        poll, pk.x, pk.y, 4, false, 0, 0, 0, poll, 4, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    assert(chain == chain_of(poll, bs));
    assert(state == 0);
    assert(winner == NO_WINNER);
    assert((counts[0] == 50) & (counts[1] == 0) & (counts[2] == 107) & (counts[3] == 0));
}

#[test]
fn test_outcome_winner_only() {
    let poll = 77;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [
        test_ballot(pk, poll, 0xb1, 10, 1, 21),
        test_ballot(pk, poll, 0xb2, 10, 3, 22),
        test_ballot(pk, poll, 0xb3, 1, 3, 23),
    ];
    // minCounted 5: only the two weight-10 ballots count toward minBallots 2.
    let (_, _, counts, winner) = main(
        poll, pk.x, pk.y, 4, true, 5, 0, 2, poll, 3, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    assert(winner == 3);
    assert(counts == [0; MAX_OPTIONS]);
}

#[test]
fn test_outcome_quorum_not_met() {
    let poll = 77;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [test_ballot(pk, poll, 0xb1, 10, 1, 21), test_ballot(pk, poll, 0xb3, 1, 3, 23)];
    // One counted ballot against minBallots 2.
    let (_, _, _, winner) = main(
        poll, pk.x, pk.y, 4, true, 5, 0, 2, poll, 2, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    assert(winner == NO_WINNER);
}

#[test]
fn test_outcome_min_weight() {
    let poll = 78;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [test_ballot(pk, poll, 0xb1, 10, 1, 21)];
    let (_, _, _, w1) = main(
        poll, pk.x, pk.y, 2, true, 0, 10, 0, poll, 1, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    let (_, _, _, w2) = main(
        poll, pk.x, pk.y, 2, true, 0, 11, 0, poll, 1, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    assert(w1 == 1);
    assert(w2 == NO_WINNER);
}

#[test]
fn test_count_limits_what_is_hashed() {
    let poll = 5;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [test_ballot(pk, poll, 0xc1, 3, 1, 31), test_ballot(pk, poll, 0xc2, 4, 0, 32)];
    // Processing only the first ballot cannot end at the chain of both (the contract compares).
    let (chain, _, counts, _) = main(
        poll, pk.x, pk.y, 2, false, 0, 0, 0, poll, 1, 0, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
    assert(chain != chain_of(poll, bs));
    assert((counts[0] == 0) & (counts[1] == 3));
}

#[test(should_fail)]
fn test_wrong_key_rejected() {
    let poll = 5;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [test_ballot(pk, poll, 0xc1, 3, 1, 31)];
    let _ = main(
        poll, pk.x, pk.y, 2, false, 0, 0, 0, poll, 1, 0, true,
        TEST_SK.lo + 1, TEST_SK.hi, padded(bs), [0; MAX_OPTIONS], 0,
    );
}

#[test(should_fail)]
fn test_forged_state_rejected() {
    let poll = 9;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let bs = [test_ballot(pk, poll, 0xd3, 7, 1, 43)];
    let mut fake = [0; MAX_OPTIONS];
    fake[0] = 1000;
    // Claims a running state it cannot open.
    let _ = main(
        poll, pk.x, pk.y, 3, false, 0, 0, 0, poll, 1, 12345, true,
        TEST_SK.lo, TEST_SK.hi, padded(bs), fake, 0,
    );
}

#[test]
fn test_two_batches() {
    let poll = 9;
    let pk = fixed_base_scalar_mul(TEST_SK);
    let first = [test_ballot(pk, poll, 0xd1, 5, 0, 41), test_ballot(pk, poll, 0xd2, 6, 1, 42)];
    let second = [test_ballot(pk, poll, 0xd3, 7, 1, 43)];
    let (mid, st, c1, w1) = main(
        poll, pk.x, pk.y, 3, false, 0, 0, 0, poll, 2, 0, false,
        TEST_SK.lo, TEST_SK.hi, padded(first), [0; MAX_OPTIONS], 0,
    );
    assert(mid == chain_of(poll, first));
    assert(st != 0);
    assert((c1 == [0; MAX_OPTIONS]) & (w1 == NO_WINNER));
    let mut running = [0; MAX_OPTIONS];
    running[0] = 5;
    running[1] = 6;
    let (end, st2, total, _) = main(
        poll, pk.x, pk.y, 3, false, 0, 0, 0, mid, 1, st, true,
        TEST_SK.lo, TEST_SK.hi, padded(second), running, 2,
    );
    assert(end == chain_of(poll, [first[0], first[1], second[0]]));
    assert(st2 == 0);
    assert((total[0] == 5) & (total[1] == 13) & (total[2] == 0));
}
