// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test, console2} from "forge-std/Test.sol";

interface IHonk {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs)
        external
        view
        returns (bool);
}

/// @notice Verifier gas and runtime size of each measured circuit (fixtures and verifiers from
///         circuits/voting/js/bench-bbjs.mjs). Design doc: docs/design/noir-voting-scheme.md.
contract NoirVerifierGasTest is Test {
    uint256 internal constant EIP170 = 24_576;

    function _measure(string memory artifact, string memory fixture) internal {
        address v = deployCode(artifact);
        string memory json = vm.readFile(string.concat("noir/test/fixtures/gas/", fixture, ".json"));
        bytes memory proof = vm.parseJsonBytes(json, ".proof");
        bytes32[] memory pi = vm.parseJsonBytes32Array(json, ".publicInputs");
        uint256 g = gasleft();
        bool ok = IHonk(v).verify(proof, pi);
        g -= gasleft();
        assertTrue(ok, fixture);
        console2.log(fixture);
        console2.log("  verify gas", g);
        console2.log("  public inputs", pi.length);
        console2.log("  proof bytes", proof.length);
        console2.log("  runtime bytes", v.code.length);
        console2.log("  over EIP-170", v.code.length > EIP170);
        // Calldata of the proof alone (16 gas per nonzero byte, 4 per zero byte).
        uint256 cd;
        for (uint256 i; i < proof.length; ++i) {
            cd += proof[i] == 0 ? 4 : 16;
        }
        console2.log("  proof calldata gas", cd);
    }

    function test_gas_ballot() public {
        _measure("BallotVerifier.sol:BallotVerifier", "ballot");
    }

    function test_gas_ballotElgamal() public {
        _measure("BallotElgamalVerifier.sol:BallotElgamalVerifier", "ballot_elgamal");
    }

    function test_gas_tally() public {
        _measure("TallyVerifier.sol:TallyVerifier", "tally");
    }

    function test_gas_tallyB128() public {
        _measure("TallyB128Verifier.sol:TallyB128Verifier", "tally_b128");
    }

    /// @dev Reference only: non-ZK proofs leak witness information (the decryptor key and the
    ///      choices) and are not usable for the scheme.
    function test_gas_tallyNoZkOptimized() public {
        _measure("TallyNoZkOptVerifier.sol:TallyNoZkOptVerifier", "tally_nozk");
    }
}
