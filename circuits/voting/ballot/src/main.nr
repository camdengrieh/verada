//! Ballot of `NoirVotingScheme` (design C): `(E.x, E.y, c)` for `choice` in poll `poll_id`,
//! voter `voter`, encrypted to the poll's decryptor key `pk` with the ephemeral scalar `e`.
//!
//! The browser only *executes* this program (noir_js, a few ms) to get the three ballot fields;
//! the scheme needs no ballot proof, since the tally circuit validates every ballot it decrypts.
//! Proving it is optional: a proof shows the ballot is well formed (in-range choice, encrypted to
//! `pk`, bound to the voter and poll), which the design keeps as an opt-in for a scheme variant
//! that must reject malformed ballots at cast time. Its cost is measured in the design doc.

use std::embedded_curve_ops::EmbeddedCurveScalar;
use varada_voting::{encrypt, MAX_OPTIONS, point};

fn main(
    poll_id: pub Field,
    voter: pub Field,
    pk_x: pub Field,
    pk_y: pub Field,
    option_count: pub u32,
    e_lo: Field,
    e_hi: Field,
    choice: u32,
) -> pub (Field, Field, Field) {
    assert(option_count <= MAX_OPTIONS);
    assert(choice < option_count);
    encrypt(
        EmbeddedCurveScalar { lo: e_lo, hi: e_hi },
        point(pk_x, pk_y),
        poll_id,
        voter,
        choice as Field,
    )
}

#[test]
fn test_ballot_decrypts() {
    let sk = EmbeddedCurveScalar { lo: 9, hi: 9 };
    let pk = std::embedded_curve_ops::fixed_base_scalar_mul(sk);
    let (ex, ey, c) = main(42, 0xfeed, pk.x, pk.y, 32, 1234567, 89, 31);
    let m = varada_voting::decrypt(sk, varada_voting::Ballot { voter: 0xfeed, weight: 1, ex, ey, c }, 42);
    assert(m == 31);
}

#[test(should_fail)]
fn test_out_of_range_choice_unprovable() {
    let _ = main(42, 0xfeed, 1, 17631683881184975370165255887551781615748388533673675138860, 4, 1, 0, 4);
}
