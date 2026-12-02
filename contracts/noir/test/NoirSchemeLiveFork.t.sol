// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test, console2} from "forge-std/Test.sol";

import {NoirBallotChain} from "../../src/governance/NoirBallotChain.sol";
import {ITallyVerifier, NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {TallyVerifier} from "../src/TallyVerifier.sol";

interface ILiveOwned {
    function owner() external view returns (address);
}

interface ILiveEpochGovernor is ILiveOwned {
    function scheme() external view returns (address);
    function setScheme(address scheme_) external;
    function currentEpoch() external view returns (uint256);
    function epochScheme(address token, uint256 epoch) external view returns (address);
    function tallyGrace() external view returns (uint256);
    function epochLength() external view returns (uint256);
}

interface ILiveTakeoverGovernor is ILiveOwned {
    function setScheme(address scheme_) external;
}

interface ILiveRotationGovernor is ILiveOwned {
    function setScheme(address scheme_) external;
    function maxOptions() external view returns (uint256);
}

/// @notice Migration rehearsal against the LIVE mainnet governors (deployments/1.json,
///         deployments/1-live.json) on a fork: deploy the verifier and NoirVotingScheme, then
///         have each governor's owner call `setScheme`. No governor or vault is redeployed.
///         Runs only with ETH_RPC_URL set:
///         ETH_RPC_URL=https://ethereum-rpc.publicnode.com FOUNDRY_PROFILE=noir \
///           forge test --match-contract NoirSchemeLiveFork -vv
contract NoirSchemeLiveForkTest is Test {
    ILiveEpochGovernor internal constant EPOCH =
        ILiveEpochGovernor(0xa7b1aD2bDf77933A7Ad4b47c24F35d14f7646f89);
    ILiveTakeoverGovernor internal constant TAKEOVER =
        ILiveTakeoverGovernor(0x3caB70d288F2afd2B4C5dC65cAfb87fE6102Ab42);
    ILiveRotationGovernor internal constant ROTATION =
        ILiveRotationGovernor(0x68689D0B59d6893B5088cF5D6634e779333d82A0);
    address internal constant ZAMA_SCHEME = 0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6;

    NoirVotingScheme internal scheme;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
    }

    function test_fork_setSchemeOnLiveGovernors() public {
        assertEq(EPOCH.scheme(), ZAMA_SCHEME, "live epoch governor runs the Zama scheme");
        address schemeOwner = EPOCH.owner();

        uint256 g = gasleft();
        TallyVerifier verifier = new TallyVerifier();
        console2.log("deploy TallyVerifier gas", g - gasleft());
        g = gasleft();
        NoirBallotChain chain = new NoirBallotChain();
        console2.log("deploy NoirBallotChain gas", g - gasleft());
        g = gasleft();
        scheme = new NoirVotingScheme(schemeOwner, ITallyVerifier(address(verifier)), chain);
        console2.log("deploy NoirVotingScheme gas (noir profile build)", g - gasleft());

        vm.startPrank(schemeOwner);
        scheme.setGovernor(address(EPOCH), true);
        scheme.setGovernor(address(TAKEOVER), true);
        scheme.setGovernor(address(ROTATION), true);
        // A placeholder key (the generator); the real one comes from the key ceremony.
        scheme.addKey(1, 17631683881184975370165255887551781615748388533673675138860, bytes32(0));
        scheme.setDefaultKey(1);
        vm.stopPrank();

        vm.prank(EPOCH.owner());
        EPOCH.setScheme(address(scheme));
        vm.prank(TAKEOVER.owner());
        TAKEOVER.setScheme(address(scheme));
        vm.prank(ROTATION.owner());
        ROTATION.setScheme(address(scheme));

        assertEq(EPOCH.scheme(), address(scheme));
        // RotationGovernor caps rounds at its own MAX_OPTIONS (10), whatever the scheme allows.
        assertEq(ROTATION.maxOptions(), 10);
        console2.log("epoch owner", EPOCH.owner());
        console2.log("takeover owner", TAKEOVER.owner());
        console2.log("rotation owner", ROTATION.owner());
        console2.log("tallyGrace", EPOCH.tallyGrace());
        console2.log("epochLength", EPOCH.epochLength());
        console2.log("currentEpoch", EPOCH.currentEpoch());
    }
}
