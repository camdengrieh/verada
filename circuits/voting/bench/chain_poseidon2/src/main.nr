//! Bench: N steps of the scheme's Poseidon2 ballot hash chain (`varada_voting::chain_step`).
//! Per-step cost = (N=17 - N=1) / 16.

use varada_voting::{Ballot, chain_step};

global N: u32 = 1;

fn main(seed: Field, fields: [[Field; 5]; N]) -> pub Field {
    let mut h = seed;
    for i in 0..N {
        let f = fields[i];
        h = chain_step(h, Ballot { voter: f[0], weight: f[1] as u64, ex: f[2], ey: f[3], c: f[4] });
    }
    h
}
