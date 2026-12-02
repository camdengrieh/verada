//! Bench: N steps of a sha256 ballot hash chain over the same 192-byte preimage as the keccak
//! bench (three blocks plus the padding block). Per-step cost = (N=17 - N=1) / 16.

global N: u32 = 1;

global IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

fn sha192(input: [u8; 192]) -> [u8; 32] {
    let mut state = IV;
    for blk in 0..3 {
        let mut words: [u32; 16] = [0; 16];
        for w in 0..16 {
            let o = blk * 64 + w * 4;
            words[w] = ((input[o] as u32) << 24) + ((input[o + 1] as u32) << 16)
                + ((input[o + 2] as u32) << 8) + (input[o + 3] as u32);
        }
        state = std::hash::sha256_compression(words, state);
    }
    let mut pad: [u32; 16] = [0; 16];
    pad[0] = 0x80000000;
    pad[15] = 192 * 8;
    state = std::hash::sha256_compression(pad, state);
    let mut out: [u8; 32] = [0; 32];
    for w in 0..8 {
        for j in 0..4 {
            out[w * 4 + j] = (state[w] >> (24 - 8 * j as u32)) as u8;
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
        h = sha192(pre);
    }
    h
}
