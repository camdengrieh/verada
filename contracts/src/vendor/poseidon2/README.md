# Poseidon2 (BN254, t = 4) in Yul

`LibPoseidon2Yul.sol` is copied unchanged from
[zemse/poseidon2-evm](https://github.com/zemse/poseidon2-evm) at commit
`30c69861b6bf2cb1a93583e05a4713c275f1bc28` (`src/bn254/yul/LibPoseidon2Yul.sol`, MIT, see
`LICENSE`). It is not audited.

`NoirVotingScheme` uses only `poseidon2_core(s0, s1, s2, s3)`, which is lane 0 of
Barretenberg's `poseidon2_permutation` (Noir `std::hash::poseidon2_permutation`). Compatibility
with the circuits is checked by `contracts/noir/test/NoirVotingScheme.t.sol`
(`test_chainStepMatchesNoir`, a vector printed by `circuits/voting/lib` `test_chain_step_vector`)
and end to end by every tally proof fixture, whose chain the contract recomputes.
