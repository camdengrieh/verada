//! Bench: N steps of a keccak256 ballot hash chain, `h' = keccak256(abi.encode(h, voter, weight,
//! ex, ey, c))` (192 bytes, two keccak-f[1600] blocks), as an on-chain keccak chain would need.
//! Compile with N = 1 and N = 17; the per-step cost is the difference / 16.

global N: u32 = 1;

fn keccak192(input: [u8; 192]) -> [u8; 32] {
    // Rate 136 bytes: block 1 = bytes 0..136, block 2 = bytes 136..192 + pad10*1.
    let mut state: [u64; 25] = [0; 25];
    for lane in 0..17 {
        let mut v: u64 = 0;
        for j in 0..8 {
            v += (input[lane * 8 + j] as u64) << (8 * j as u64);
        }
        state[lane] ^= v;
    }
    state = std::hash::keccakf1600(state);
    let mut block: [u8; 136] = [0; 136];
    for i in 0..56 {
        block[i] = input[136 + i];
    }
    block[56] = 0x01;
    block[135] = 0x80;
    for lane in 0..17 {
        let mut v: u64 = 0;
        for j in 0..8 {
            v += (block[lane * 8 + j] as u64) << (8 * j as u64);
        }
        state[lane] ^= v;
    }
    state = std::hash::keccakf1600(state);
    let mut out: [u8; 32] = [0; 32];
    for lane in 0..4 {
        for j in 0..8 {
            out[lane * 8 + j] = (state[lane] >> (8 * j as u64)) as u8;
        }
    }
    out
}

fn main(seed: [u8; 32], fields: [[Field; 5]; N]) -> pub [u8; 32] {
    let mut h = seed;
    for i in 0..N {
        let mut pre: [u8; 192] = [0; 192];
        for j in 0..32 {
            pre[j] = h[j];
        }
        for f in 0..5 {
            let bytes: [u8; 32] = fields[i][f].to_be_bytes();
            for j in 0..32 {
                pre[32 + 32 * f + j] = bytes[j];
            }
        }
        h = keccak192(pre);
    }
    h
}
