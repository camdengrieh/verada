// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test, console2} from "forge-std/Test.sol";

import {IBallotGovernor, IVotingScheme, NO_WINNER} from "../../src/interfaces/IVotingScheme.sol";
import {NoirBallotChain} from "../../src/governance/NoirBallotChain.sol";
import {ITallyVerifier, NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {TallyVerifier} from "../src/TallyVerifier.sol";

/// @dev Minimal governor: fixed weights, opens and closes polls on the scheme.
contract MockBallotGovernor is IBallotGovernor {
    NoirVotingScheme public immutable scheme;
    mapping(address voter => uint64) public weightOf;
    uint32 public minVoters = 1;

    constructor(NoirVotingScheme scheme_) {
        scheme = scheme_;
    }

    function setWeight(address voter, uint64 w) external {
        weightOf[voter] = w;
    }

    function open(address token, uint256 scope, uint8 n) external {
        scheme.open(token, scope, n);
    }

    function closeTally(address token, uint256 scope) external {
        scheme.requestTally(token, scope);
    }

    function closeOutcome(address token, uint256 scope, uint64 minWeight, uint32 minBallots)
        external
    {
        scheme.requestOutcome(token, scope, minWeight, minBallots);
    }

    function authorizeBallot(address, uint256, address voter, bytes32)
        external
        view
        returns (uint64)
    {
        require(msg.sender == address(scheme), "not scheme");
        return weightOf[voter];
    }
}

/// @notice End-to-end checks of the Noir scheme against fixtures from
///         circuits/voting/js/fixtures.mjs (ballots built with the ballot program, tally proofs
///         from native bb), with gas figures.
contract NoirVotingSchemeTest is Test {
    // Must match circuits/voting/js/fixtures.mjs.
    address internal constant SCHEME = 0x5c4E3E0000000000000000000000000000000001;
    address internal constant GOVERNOR = 0x5C4E3E00000000000000000000000000000000A1;
    address internal constant TOKEN = 0x5C4E3e00000000000000000000000000000000b1;

    address internal owner = makeAddr("owner");
    NoirVotingScheme internal scheme;
    MockBallotGovernor internal gov;
    TallyVerifier internal verifier;
    string internal json;

    function setUp() public {
        vm.chainId(31337);
        json = vm.readFile("noir/test/fixtures/noir-voting.json");
        verifier = new TallyVerifier();
        deployCodeTo(
            "NoirVotingScheme.sol:NoirVotingScheme",
            abi.encode(owner, address(verifier), address(new NoirBallotChain())),
            SCHEME
        );
        scheme = NoirVotingScheme(SCHEME);
        deployCodeTo("NoirVotingScheme.t.sol:MockBallotGovernor", abi.encode(scheme), GOVERNOR);
        gov = MockBallotGovernor(GOVERNOR);

        vm.startPrank(owner);
        scheme.setGovernor(GOVERNOR, true);
        uint32 id = scheme.addKey(
            vm.parseJsonUint(json, ".pk.x"), vm.parseJsonUint(json, ".pk.y"), keccak256("test key")
        );
        scheme.setDefaultKey(id);
        vm.stopPrank();
    }

    // ---- helpers

    function _poll(uint256 i) internal pure returns (string memory) {
        return string.concat(".polls[", vm.toString(i), "]");
    }

    /// @dev Casts every fixture ballot of poll `i`; returns the gas of the first and the last.
    function _castAll(uint256 i, uint256 scope) internal returns (uint256 firstGas, uint256 lastGas) {
        string memory p = _poll(i);
        address[] memory voters = vm.parseJsonAddressArray(json, string.concat(p, ".voters"));
        for (uint256 k; k < voters.length; ++k) {
            string memory b = string.concat(p, ".ballots[", vm.toString(k), "]");
            gov.setWeight(voters[k], uint64(vm.parseJsonUint(json, string.concat(b, ".weight"))));
            bytes memory ballot = vm.parseJsonBytes(json, string.concat(b, ".ballot"));
            vm.prank(voters[k]);
            uint256 g = gasleft();
            scheme.castBallot(GOVERNOR, TOKEN, scope, ballot);
            g -= gasleft();
            if (k == 0) firstGas = g;
            lastGas = g;
        }
    }

    function _counts(string memory path) internal view returns (uint64[] memory c) {
        uint256[] memory raw = vm.parseJsonUintArray(json, path);
        c = new uint64[](raw.length);
        for (uint256 i; i < raw.length; ++i) {
            c[i] = uint64(raw[i]);
        }
    }

    // ---- format compatibility

    function test_chainStepMatchesNoir() public {
        // circuits/voting/lib `test_chain_step_vector`.
        assertEq(
            scheme.ballotChain().step(42, address(0xa11ce), 1000, 1, 2, 3),
            0x26dbcdf75a7392fe7a112ccf26a26a2b2b13039a6899aeeb05c14e9cb6492808
        );
    }

    function test_pollIdMatchesFixture() public view {
        uint256 id = scheme.pollId(GOVERNOR, TOKEN, 1);
        assertEq(bytes32(id), vm.parseJsonBytes32(json, ".polls[0].publicInputs[0]"));
    }

    // ---- tally poll

    function test_tallyPoll_endToEnd() public {
        gov.open(TOKEN, 1, 4);
        (uint256 g0, uint256 g1) = _castAll(0, 1);
        console2.log("castBallot gas, first ballot", g0);
        console2.log("castBallot gas, later ballot", g1);
        (,,,,, uint256 head) = scheme.tallyCursor(GOVERNOR, TOKEN, 1);
        assertEq(head, vm.parseJsonUint(json, ".polls[0].chainOut"), "chain matches the circuit");

        gov.closeTally(TOKEN, 1);
        uint64[] memory counts = _counts(".polls[0].counts");
        bytes memory proof = vm.parseJsonBytes(json, ".polls[0].proof");
        uint256 g = gasleft();
        scheme.submitTally(GOVERNOR, TOKEN, 1, abi.encode(counts), proof);
        console2.log("submitTally gas (one proof, 6 ballots)", g - gasleft());

        (bool fin, uint64[] memory got) = scheme.tallyOf(GOVERNOR, TOKEN, 1);
        assertTrue(fin);
        // Copied ballot (voter 5, weight 1000) and the out-of-range one count as nothing.
        assertEq(got.length, 4);
        assertEq(got[0], 50);
        assertEq(got[1], 0);
        assertEq(got[2], 107);
        assertEq(got[3], 9);
    }

    function test_tallyPoll_wrongCountsRejected() public {
        gov.open(TOKEN, 1, 4);
        _castAll(0, 1);
        gov.closeTally(TOKEN, 1);
        uint64[] memory counts = _counts(".polls[0].counts");
        counts[0] += 1;
        bytes memory proof = vm.parseJsonBytes(json, ".polls[0].proof");
        vm.expectRevert();
        scheme.submitTally(GOVERNOR, TOKEN, 1, abi.encode(counts), proof);
    }

    function test_tallyPoll_proofOfAnotherPollRejected() public {
        // Poll A's proof against the same ballots cast in scope 9 (other poll id, other chain).
        gov.open(TOKEN, 9, 4);
        _castAll(0, 9);
        gov.closeTally(TOKEN, 9);
        bytes memory proof = vm.parseJsonBytes(json, ".polls[0].proof");
        vm.expectRevert();
        scheme.submitTally(GOVERNOR, TOKEN, 9, abi.encode(_counts(".polls[0].counts")), proof);
    }

    function test_verifierGas() public view {
        bytes memory proof = vm.parseJsonBytes(json, ".polls[0].proof");
        bytes32[] memory pi = vm.parseJsonBytes32Array(json, ".polls[0].publicInputs");
        uint256 g = gasleft();
        bool ok = verifier.verify(proof, pi);
        console2.log("TallyVerifier.verify gas (ZK UltraHonk, 2^16, 47 public inputs)", g - gasleft());
        console2.log("proof bytes", proof.length);
        assertTrue(ok);
    }

    // ---- outcome poll

    function test_outcomePoll_endToEnd() public {
        vm.prank(owner);
        scheme.setMinCountedWeight(GOVERNOR, 5);
        gov.open(TOKEN, 2, 3);
        _castAll(1, 2);
        gov.closeOutcome(TOKEN, 2, 0, 2);
        bytes memory proof = vm.parseJsonBytes(json, ".polls[1].proof");
        uint256 g = gasleft();
        scheme.submitOutcome(GOVERNOR, TOKEN, 2, abi.encode(uint256(2)), proof);
        console2.log("submitOutcome gas", g - gasleft());
        (bool fin, uint8 w) = scheme.outcomeOf(GOVERNOR, TOKEN, 2);
        assertTrue(fin);
        assertEq(w, 2);
        (bool tfin,) = scheme.tallyOf(GOVERNOR, TOKEN, 2);
        assertFalse(tfin, "outcome polls never publish counts");
    }

    function test_outcomePoll_otherWinnerRejected() public {
        vm.prank(owner);
        scheme.setMinCountedWeight(GOVERNOR, 5);
        gov.open(TOKEN, 2, 3);
        _castAll(1, 2);
        gov.closeOutcome(TOKEN, 2, 0, 2);
        bytes memory proof = vm.parseJsonBytes(json, ".polls[1].proof");
        vm.expectRevert();
        scheme.submitOutcome(GOVERNOR, TOKEN, 2, abi.encode(uint256(1)), proof);
        vm.expectRevert();
        scheme.submitOutcome(GOVERNOR, TOKEN, 2, abi.encode(uint256(NO_WINNER)), proof);
    }

    function test_outcomePoll_plainQuorumFinalAtOnce() public {
        vm.prank(owner);
        scheme.setMinCountedWeight(GOVERNOR, 5);
        gov.open(TOKEN, 2, 3);
        _castAll(1, 2);
        // Two ballots of weight >= 5 against a minimum of 3: no proof needed.
        gov.closeOutcome(TOKEN, 2, 0, 3);
        (bool fin, uint8 w) = scheme.outcomeOf(GOVERNOR, TOKEN, 2);
        assertTrue(fin);
        assertEq(w, NO_WINNER);
    }

    // ---- multi-batch

    function test_twoBatches_endToEnd() public {
        gov.open(TOKEN, 3, 5);
        _castAll(2, 3);
        gov.closeTally(TOKEN, 3);
        string memory b0 = ".polls[2].batches[0]";
        uint256 stateOut = vm.parseJsonUint(json, string.concat(b0, ".stateOut"));
        bytes memory proof0 = vm.parseJsonBytes(json, string.concat(b0, ".proof"));
        uint256 g = gasleft();
        scheme.submitBatch(GOVERNOR, TOKEN, 3, stateOut, proof0);
        console2.log("submitBatch gas (32 ballots)", g - gasleft());
        uint64[] memory counts = _counts(".polls[2].counts");
        scheme.submitTally(
            GOVERNOR,
            TOKEN,
            3,
            abi.encode(counts),
            vm.parseJsonBytes(json, ".polls[2].batches[1].proof")
        );
        (bool fin, uint64[] memory got) = scheme.tallyOf(GOVERNOR, TOKEN, 3);
        assertTrue(fin);
        // Voter i (0..39) chose i % 5 with weight i + 1.
        uint64[5] memory want;
        for (uint64 i; i < 40; ++i) {
            want[i % 5] += i + 1;
        }
        for (uint256 j; j < 5; ++j) {
            assertEq(got[j], want[j]);
        }
    }

    function test_finalProofBeforeBatchRejected() public {
        gov.open(TOKEN, 3, 5);
        _castAll(2, 3);
        gov.closeTally(TOKEN, 3);
        vm.expectRevert();
        scheme.submitTally(
            GOVERNOR,
            TOKEN,
            3,
            abi.encode(_counts(".polls[2].counts")),
            vm.parseJsonBytes(json, ".polls[2].batches[1].proof")
        );
    }

    // ---- ballot checks

    function test_castBallot_rejectsMalformed() public {
        gov.open(TOKEN, 1, 4);
        address v = address(0x7001);
        gov.setWeight(v, 10);
        uint256 r = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;
        uint256 gy = 17631683881184975370165255887551781615748388533673675138860;
        vm.startPrank(v);
        vm.expectRevert(IVotingScheme.InvalidBallot.selector);
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(1), uint256(2), uint256(3)));
        vm.expectRevert(IVotingScheme.InvalidBallot.selector);
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(0), uint256(0), uint256(3)));
        vm.expectRevert(IVotingScheme.InvalidBallot.selector);
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(1), gy, r));
        vm.expectRevert(IVotingScheme.InvalidBallot.selector);
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(1) + r, gy, uint256(3)));
        vm.expectRevert(IVotingScheme.InvalidBallot.selector);
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encodePacked(uint256(1), gy));
        // The generator itself is a valid ephemeral key; a second ballot is refused.
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(1), gy, uint256(3)));
        vm.expectRevert(abi.encodeWithSelector(IVotingScheme.AlreadyVoted.selector, v));
        scheme.castBallot(GOVERNOR, TOKEN, 1, abi.encode(uint256(1), gy, uint256(3)));
        vm.stopPrank();
    }

    function test_emptyPollFinalAtOnce() public {
        gov.open(TOKEN, 4, 4);
        gov.closeTally(TOKEN, 4);
        (bool fin, uint64[] memory c) = scheme.tallyOf(GOVERNOR, TOKEN, 4);
        assertTrue(fin);
        assertEq(c.length, 4);
    }

    function test_openGas() public {
        uint256 g = gasleft();
        gov.open(TOKEN, 5, 32);
        console2.log("open gas (via governor, cold poll)", g - gasleft());
    }
}
