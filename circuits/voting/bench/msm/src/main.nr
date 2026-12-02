//! Bench: N variable-base Grumpkin scalar multiplications (254-bit scalars, one
//! `multi_scalar_mul` call each) plus N fixed-base ones. Compare N = 1 and N = 17, and the
//! `FIXED_ONLY` variant, to split the two costs.

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul,
};

global N: u32 = 1;
global FIXED_ONLY: bool = false;

fn main(px: Field, py: Field, scalars: [EmbeddedCurveScalar; N]) -> pub Field {
    let mut acc = 0;
    for i in 0..N {
        let f = fixed_base_scalar_mul(scalars[i]);
        acc += f.x;
        if !FIXED_ONLY {
            let v = multi_scalar_mul([EmbeddedCurvePoint { x: px, y: py }], [scalars[i]]);
            acc += v.x;
        }
    }
    acc
}
