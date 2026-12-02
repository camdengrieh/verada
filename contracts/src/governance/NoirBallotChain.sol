// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {LibPoseidon2Yul} from "../vendor/poseidon2/LibPoseidon2Yul.sol";

/// @title NoirBallotChain
/// @notice One step of `NoirVotingScheme`'s ballot hash chain, `circuits/voting/lib` `chain_step`:
///         `h = P(prev, voter * 2^64 + weight, ex, CAP_1)[0]`, `next = P(h, ey, c, CAP_2)[0]`,
///         where `P` is Barretenberg's Poseidon2 permutation (BN254, t = 4).
/// @dev A separate contract because the permutation is ~10 KB of code: inlined into the scheme
///      under via-IR it pushes the scheme past EIP-170. Stateless; one deployment serves every
///      scheme.
contract NoirBallotChain {
    uint256 internal constant CHAIN_CAP_1 = (2 << 64) + 3;
    uint256 internal constant CHAIN_CAP_2 = (4 << 64) + 3;

    function step(uint256 prev, address voter, uint64 weight, uint256 ex, uint256 ey, uint256 c)
        external
        pure
        returns (uint256 h)
    {
        h = prev;
        uint256 a = (uint256(uint160(voter)) << 64) | weight;
        uint256 b = ex;
        uint256 cap = CHAIN_CAP_1;
        for (uint256 i; i < 2; ++i) {
            h = LibPoseidon2Yul.poseidon2_core(h, a, b, cap);
            (a, b, cap) = (ey, c, CHAIN_CAP_2);
        }
    }
}
