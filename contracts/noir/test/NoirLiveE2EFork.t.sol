// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test, Vm, console2} from "forge-std/Test.sol";

import {NoirBallotChain} from "../../src/governance/NoirBallotChain.sol";
import {ITallyVerifier, NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {DonationAsset} from "../../src/interfaces/IDonationAsset.sol";
import {ICauseRegistry} from "../../src/interfaces/ICauseRegistry.sol";
import {IEpochGovernor} from "../../src/interfaces/IEpochGovernor.sol";
import {IRotationGovernor, RotationPeriod} from "../../src/interfaces/IRotationGovernor.sol";
import {ITakeoverGovernor} from "../../src/interfaces/ITakeoverGovernor.sol";
import {ITokenProfileRegistry} from "../../src/interfaces/ITokenProfileRegistry.sol";
import {IVaradaFactory} from "../../src/interfaces/IVaradaFactory.sol";
import {NO_WINNER} from "../../src/interfaces/IVotingScheme.sol";
import {PollScopeLib} from "../../src/libraries/PollScopeLib.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import {ICauseCatalog} from "../../src/interfaces/ICauseCatalog.sol";
import {TallyVerifier} from "../src/TallyVerifier.sol";

/// @dev Two-entry catalogue version in one focus bucket (the layout of test/utils
///      CatalogPublish, which needs via-IR to compile).
library TwoOrgCatalog {
    uint16 internal constant BUCKET = 2 * 16;
    uint64 internal constant CATEGORIES = uint64(1) << 2;
    uint16 internal constant REGIONS = uint16(1);

    function publish(ICauseCatalog catalog, bytes32[] memory orgs)
        internal
        returns (bytes32[] memory leaves)
    {
        leaves = new bytes32[](2);
        leaves[0] = catalog.leafHash(BUCKET, 0, orgs[0]);
        leaves[1] = catalog.leafHash(BUCKET, 1, orgs[1]);
        uint32[] memory sizes = new uint32[](21 * 16);
        sizes[BUCKET] = 2;
        catalog.setVersion(Hashes.commutativeKeccak256(leaves[0], leaves[1]), sizes, bytes32(uint256(1)));
    }

    function allDraws(bytes32[] memory orgs, bytes32[] memory leaves)
        internal
        pure
        returns (IEpochGovernor.Draw[] memory d)
    {
        d = new IEpochGovernor.Draw[](2);
        for (uint256 i; i < 2; ++i) {
            bytes32[] memory proof = new bytes32[](1);
            proof[0] = leaves[1 - i];
            d[i] = IEpochGovernor.Draw({orgId: orgs[i], proof: proof});
        }
    }
}

interface IOwned {
    function owner() external view returns (address);
}

interface ISetScheme {
    function setScheme(address scheme_) external;
}

interface IRegistered {
    function isRegistered(address token) external view returns (bool);
    function epochScheme(address token, uint256 epoch) external view returns (address);
}

interface IRotationRounds {
    function closeRound(address token, uint64 target) external;
    function finalizeRound(address token, uint64 target) external;
    function minVoters() external view returns (uint32);
}

/// @notice End to end on a mainnet fork against the LIVE contracts (deployments/1.json): the
///         live EpochGovernor, RotationGovernor and TakeoverGovernor are pointed at a fresh
///         NoirVotingScheme with `setScheme` (nothing else redeployed); tokens are launched
///         through the live factory; voters cast ballots built by the ballot program (as the
///         browser does); the keeper's tally proof is generated with native bb through `vm.ffi`
///         from the scheme's own logs; the epoch and the rotation round are finalized.
///         Needs `nargo compile --workspace` in circuits/voting and `npm ci` in circuits/voting/js:
///         ETH_RPC_URL=https://ethereum-rpc.publicnode.com FOUNDRY_PROFILE=noir \
///           forge test --ffi --match-contract NoirLiveE2EFork -vv
contract NoirLiveE2EForkTest is Test {
    IEpochGovernor internal constant EPOCH =
        IEpochGovernor(0xa7b1aD2bDf77933A7Ad4b47c24F35d14f7646f89);
    address internal constant TAKEOVER = 0x3caB70d288F2afd2B4C5dC65cAfb87fE6102Ab42;
    ITokenProfileRegistry internal constant PROFILES =
        ITokenProfileRegistry(0x5B24531Db75E1cc630CFFdFc64b9A437fEdAD7b0);
    IRotationGovernor internal constant ROTATION =
        IRotationGovernor(0x68689D0B59d6893B5088cF5D6634e779333d82A0);
    IVaradaFactory internal constant FACTORY =
        IVaradaFactory(0x6ad32715cFab2543a27c778cDE3eC3613EF9818B);
    ICauseCatalog internal constant CATALOG =
        ICauseCatalog(0x6d7325D79959BdBab29C750E9c7d3Ec262f220C0);
    ICauseRegistry internal constant REGISTRY =
        ICauseRegistry(0xaa4CA19493CeD06267c7dc25F55F8f84933655Ea);
    address internal constant POOL_MANAGER = 0x000000000004444c5dc75cB358380D2e3dE08A90;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant ENDAOMENT_FACTORY = 0x10fD9348136dCea154F752fe0B6dB45Fc298A589;

    bytes32 internal constant WIKI_ORG = bytes32("200049703");
    address internal constant WIKI_ADDR = 0xe5F123750FcEa2D82b1441048F1A431FDD3D2Dc1;
    bytes32 internal constant FRESH_ORG = bytes32("999000111");

    /// @dev TEST decryptor key (the fixture key of circuits/voting/js/fixtures.mjs).
    uint256 internal constant SK = 0x0badc0ffee0ddf00d5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed;

    struct Ballot {
        address voter;
        uint64 weight;
        uint256 ex;
        uint256 ey;
        uint256 c;
    }

    struct TallyRequest {
        uint256 poll;
        uint256 pkx;
        uint256 pky;
        uint256 sk;
        uint8 optionCount;
        bool outcome;
        uint64 minCounted;
        uint64 minWeight;
        uint32 minBallots;
        uint256 chainIn;
        uint256 stateIn;
        bool finalize;
        Ballot[] ballots;
        uint64[] prevCounts;
        uint32 prevValid;
    }

    NoirVotingScheme internal scheme;
    address internal owner;
    uint256 internal pkx;
    uint256 internal pky;
    bytes32[] internal orgs;
    bytes32[] internal leaves;
    address internal creator = makeAddr("creator");
    address[] internal voters;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        owner = IOwned(address(EPOCH)).owner();
        string memory fx = vm.readFile("noir/test/fixtures/noir-voting.json");
        pkx = vm.parseJsonUint(fx, ".pk.x");
        pky = vm.parseJsonUint(fx, ".pk.y");

        // ---- migration: deploy the Noir stack and swap every live governor to it
        TallyVerifier verifier = new TallyVerifier();
        scheme = new NoirVotingScheme(owner, ITallyVerifier(address(verifier)), new NoirBallotChain());
        vm.startPrank(owner);
        scheme.setGovernor(address(EPOCH), true);
        scheme.setGovernor(address(ROTATION), true);
        scheme.setGovernor(TAKEOVER, true);
        // As the live Zama configuration (DeployLive ROTATION_MIN_COUNTED_WEIGHT).
        scheme.setMinCountedWeight(address(ROTATION), 10_000_000);
        scheme.setDefaultKey(scheme.addKey(pkx, pky, keccak256("fork test key")));
        ISetScheme(address(EPOCH)).setScheme(address(scheme));
        ISetScheme(address(ROTATION)).setScheme(address(scheme));
        ISetScheme(TAKEOVER).setScheme(address(scheme));

        // ---- a two-org catalogue version for the launch focus (owner action on the fork only)
        vm.stopPrank();
        orgs.push(WIKI_ORG);
        orgs.push(FRESH_ORG);
        vm.startPrank(IOwned(address(CATALOG)).owner());
        leaves = TwoOrgCatalog.publish(CATALOG, orgs);
        vm.stopPrank();
        vm.startPrank(IOwned(address(REGISTRY)).owner());
        bytes32 wikiCause = keccak256(abi.encode(WIKI_ORG));
        if (!REGISTRY.isActive(wikiCause)) {
            REGISTRY.addCause(wikiCause, WIKI_ORG, WIKI_ADDR, "ipfs://wiki");
        }
        vm.stopPrank();

        for (uint256 i; i < 3; ++i) {
            voters.push(makeAddr(string.concat("voter", vm.toString(i))));
        }
    }

    // ---- helpers

    function _params(string memory label, bytes32 salt)
        internal
        pure
        returns (IVaradaFactory.DeployParams memory)
    {
        return IVaradaFactory.DeployParams(
            "Noir Fork",
            "NOIR",
            "ipfs://noir-fork",
            salt,
            300,
            0,
            0,
            -69_000,
            WETH,
            label,
            bytes32(0),
            TwoOrgCatalog.CATEGORIES,
            TwoOrgCatalog.REGIONS,
            DonationAsset.Usdc
        );
    }

    /// @dev Voter i gets `amounts[i]` whole tokens out of the pool manager's balance.
    function _seed(address token, uint256[3] memory amounts) internal {
        for (uint256 i; i < 3; ++i) {
            vm.prank(POOL_MANAGER);
            IERC20(token).transfer(voters[i], amounts[i] * 1e18);
        }
    }

    function _ballot(uint256 poll, address voter, uint8 optionCount, uint8 choice)
        internal
        returns (bytes memory)
    {
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "../circuits/voting/js/ffi.mjs";
        cmd[2] = "ballot";
        cmd[3] = vm.toString(abi.encode(pkx, pky, poll, voter, optionCount, choice));
        return vm.ffi(cmd);
    }

    function _prove(TallyRequest memory q)
        internal
        returns (bytes memory proof, uint64[] memory counts, uint8 winner)
    {
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "../circuits/voting/js/ffi.mjs";
        cmd[2] = "tally";
        cmd[3] = vm.toString(abi.encode(q));
        (proof,,, counts, winner) =
            abi.decode(vm.ffi(cmd), (bytes, uint256, uint256, uint64[], uint8));
    }

    /// @dev Keeper side: the poll's ballots in chain order, from the scheme's own logs.
    function _ballotsFromLogs(Vm.Log[] memory logs, uint256 scope)
        internal
        view
        returns (Ballot[] memory out)
    {
        bytes32 castTopic = keccak256("BallotCast(address,address,uint256,address,uint64,bytes32)");
        bytes32 ctTopic =
            keccak256("BallotCiphertext(address,address,uint256,uint256,uint256,uint256,uint256)");
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(scheme) && logs[i].topics[0] == ctTopic) ++n;
        }
        out = new Ballot[](n);
        uint256 k;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(scheme) || uint256(l.topics[3]) != scope) continue;
            if (l.topics[0] == castTopic) {
                (address voter, uint64 weight,) = abi.decode(l.data, (address, uint64, bytes32));
                out[k].voter = voter;
                out[k].weight = weight;
            } else if (l.topics[0] == ctTopic) {
                (uint256 index, uint256 ex, uint256 ey, uint256 c) =
                    abi.decode(l.data, (uint256, uint256, uint256, uint256));
                assertEq(index, k, "ciphertexts arrive in chain order");
                (out[k].ex, out[k].ey, out[k].c) = (ex, ey, c);
                ++k;
            }
        }
    }

    function _request(
        address governor,
        address token,
        uint256 scope,
        uint8 optionCount,
        Ballot[] memory ballots
    ) internal view returns (TallyRequest memory q) {
        q.poll = scheme.pollId(governor, token, scope);
        q.pkx = pkx;
        q.pky = pky;
        q.sk = SK;
        q.optionCount = optionCount;
        q.chainIn = q.poll;
        q.finalize = true;
        q.ballots = ballots;
        q.prevCounts = new uint64[](0);
    }

    // ---- EpochGovernor: a tally poll, finalized to the winning cause

    address internal eToken;
    uint256 internal eEpoch;
    bytes32[] internal eOrgIds;

    function test_fork_epochEndToEnd() public {
        vm.prank(creator);
        (eToken,) = FACTORY.deployToken(_params("noir-fork-epoch", bytes32("noir-e")));
        assertTrue(IRegistered(address(EPOCH)).isRegistered(eToken), "launch registers the token");
        _seed(eToken, [uint256(5_000_000), 3_000_000, 1_500_000]);

        // Two epochs later the whole hold window lies after the transfers.
        eEpoch = EPOCH.currentEpoch() + 2;
        vm.warp(EPOCH.epochStart(eEpoch));
        vm.recordLogs();
        EPOCH.prepareBallot(eToken, eEpoch, TwoOrgCatalog.allDraws(orgs, leaves));
        Vm.Log[] memory prepared = vm.getRecordedLogs();
        bytes32 topic = keccak256("BallotPrepared(address,uint256,uint32,uint256,uint8,bytes32[])");
        for (uint256 i; i < prepared.length; ++i) {
            if (prepared[i].emitter == address(EPOCH) && prepared[i].topics[0] == topic) {
                (,,, eOrgIds) = abi.decode(prepared[i].data, (uint32, uint256, uint8, bytes32[]));
            }
        }
        assertEq(
            IRegistered(address(EPOCH)).epochScheme(eToken, eEpoch),
            address(scheme),
            "epoch pinned to Noir"
        );
        assertEq(eOrgIds.length, 2);
        vm.warp(EPOCH.votingOpensAt(eEpoch));

        Vm.Log[] memory logs = _epochBallots();
        assertEq(EPOCH.voterCount(eToken, eEpoch), 3);

        vm.warp(EPOCH.epochStart(eEpoch + 1));
        EPOCH.closeEpoch(eToken, eEpoch);
        assertTrue(scheme.isClosed(address(EPOCH), eToken, eEpoch));
        uint64[] memory submitted = _epochTally(logs);

        uint64 w0 = EPOCH.weightOf(eToken, eEpoch, voters[0]);
        uint64 w1 = EPOCH.weightOf(eToken, eEpoch, voters[1]);
        uint64 w2 = EPOCH.weightOf(eToken, eEpoch, voters[2]);
        assertEq(submitted[0], w1);
        assertEq(submitted[1], w0 + w2);

        EPOCH.finalizeEpoch(eToken, eEpoch, eOrgIds);
        bytes32 winner = keccak256(abi.encode(eOrgIds[1]));
        assertEq(EPOCH.winningCause(eToken, eEpoch), winner, "option 1 won");
        assertEq(EPOCH.tally(eToken, eEpoch, winner), w0 + w2);
    }

    function _epochBallots() internal returns (Vm.Log[] memory logs) {
        uint256 poll = scheme.pollId(address(EPOCH), eToken, eEpoch);
        uint8[3] memory choices = [uint8(1), 0, 1];
        vm.recordLogs();
        for (uint256 i; i < 3; ++i) {
            bytes memory ballot = _ballot(poll, voters[i], uint8(eOrgIds.length), choices[i]);
            vm.prank(voters[i]);
            uint256 g = gasleft();
            scheme.castBallot(address(EPOCH), eToken, eEpoch, ballot);
            console2.log("castBallot gas via live EpochGovernor", g - gasleft());
        }
        logs = vm.getRecordedLogs();
    }

    function _epochTally(Vm.Log[] memory logs) internal returns (uint64[] memory submitted) {
        uint8 n = uint8(eOrgIds.length);
        (bytes memory proof, uint64[] memory counts,) =
            _prove(_request(address(EPOCH), eToken, eEpoch, n, _ballotsFromLogs(logs, eEpoch)));
        submitted = new uint64[](n);
        for (uint256 i; i < n; ++i) {
            submitted[i] = counts[i];
        }
        uint256 g = gasleft();
        scheme.submitTally(address(EPOCH), eToken, eEpoch, abi.encode(submitted), proof);
        console2.log("submitTally gas (3 ballots)", g - gasleft());
    }

    // ---- RotationGovernor: an outcome poll, only the winner revealed

    address internal rToken;
    uint64 internal rTarget;
    uint256 internal rScope;
    bytes32[] internal rOptions;

    function test_fork_rotationEndToEnd() public {
        vm.prank(creator);
        (rToken,) = FACTORY.deployLiveToken(
            _params("noir-fork-live", bytes32("noir-r")),
            IVaradaFactory.LiveParams(
                keccak256(abi.encode(WIKI_ORG)), RotationPeriod.OneHour, 1_000_000e6
            )
        );
        _seed(rToken, [uint256(20_000_000), 10_000_000, 40_000_000]);

        // Hourly rounds weigh holdings over the day before their snapshot: rotation 25 is the
        // first whose hold window starts after launch.
        uint64 r = 25;
        rTarget = r + 1;
        vm.warp(ROTATION.rotationStart(rToken, r));
        ROTATION.prepareRound(rToken, rTarget, TwoOrgCatalog.allDraws(orgs, leaves));
        rScope = PollScopeLib.encode(PollScopeLib.KIND_ROTATION, rTarget);
        (,,,,,, rOptions) = ROTATION.roundOf(rToken, rTarget);

        Vm.Log[] memory logs = _rotationBallots();
        (,, uint40 voteEnd,,,,) = ROTATION.roundOf(rToken, rTarget);
        vm.warp(voteEnd);
        IRotationRounds(address(ROTATION)).closeRound(rToken, rTarget);
        _rotationOutcome(logs);

        vm.warp(ROTATION.rotationStart(rToken, rTarget) + 5 minutes);
        IRotationRounds(address(ROTATION)).finalizeRound(rToken, rTarget);
        (IRotationGovernor.RoundStatus st,,,, bytes32 won,,) = ROTATION.roundOf(rToken, rTarget);
        assertEq(uint8(st), uint8(IRotationGovernor.RoundStatus.Applied), "round applied");
        assertEq(won, rOptions[1], "winner is option 1 (roundOf lists cause ids)");
    }

    /// @dev Voters 0 and 1 pick option 0 (the current cause); voter 2, the largest holder, picks
    ///      option 1, which wins only because its weight beats the other two together.
    function _rotationBallots() internal returns (Vm.Log[] memory logs) {
        uint256 poll = scheme.pollId(address(ROTATION), rToken, rScope);
        uint8[3] memory choices = [uint8(0), 0, 1];
        vm.recordLogs();
        for (uint256 i; i < 3; ++i) {
            bytes memory ballot = _ballot(poll, voters[i], uint8(rOptions.length), choices[i]);
            vm.prank(voters[i]);
            uint256 g = gasleft();
            scheme.castBallot(address(ROTATION), rToken, rScope, ballot);
            console2.log("castBallot gas via live RotationGovernor", g - gasleft());
        }
        logs = vm.getRecordedLogs();
    }

    function _rotationOutcome(Vm.Log[] memory logs) internal {
        TallyRequest memory q = _request(
            address(ROTATION), rToken, rScope, uint8(rOptions.length), _ballotsFromLogs(logs, rScope)
        );
        q.outcome = true;
        q.minCounted = 10_000_000; // setMinCountedWeight(ROTATION, 10M)
        q.minWeight = 1; // closeRound's requestOutcome(token, scope, 1)
        // The hidden quorum is minVoters, checked only when counting is on and minVoters > 1.
        uint32 minVoters = IRotationRounds(address(ROTATION)).minVoters();
        q.minBallots = minVoters > 1 ? minVoters : 0;
        (bytes memory proof,, uint8 winner) = _prove(q);
        assertEq(winner, 1, "40M beats 20M + 10M");
        uint256 g = gasleft();
        scheme.submitOutcome(address(ROTATION), rToken, rScope, abi.encode(uint256(winner)), proof);
        console2.log("submitOutcome gas (3 ballots)", g - gasleft());
        (bool fin, uint8 w) = scheme.outcomeOf(address(ROTATION), rToken, rScope);
        assertTrue(fin);
        assertEq(w, 1);
        assertTrue(w != NO_WINNER);
    }

    // ---- TakeoverGovernor: a two-option tally poll, executed

    address internal tToken;
    uint256 internal tId;

    function test_fork_takeoverEndToEnd() public {
        ITakeoverGovernor gov = ITakeoverGovernor(TAKEOVER);
        vm.prank(creator);
        (tToken,) = FACTORY.deployToken(_params("noir-fork-takeover", bytes32("noir-t")));
        _seed(tToken, [uint256(5_000_000), 3_000_000, 1_500_000]);
        ITakeoverGovernor.Params memory p = gov.params();
        vm.warp(block.timestamp + p.minTokenAge + p.lookback + 1);

        vm.prank(voters[0]);
        tId = gov.propose(tToken, voters[0]);
        uint256 poll = scheme.pollId(TAKEOVER, tToken, tId);
        // voter 0 and 2 FOR (1), voter 1 AGAINST (0): 6.5M for, 3M against.
        uint8[3] memory choices = [uint8(1), 0, 1];
        vm.recordLogs();
        for (uint256 i; i < 3; ++i) {
            bytes memory ballot = _ballot(poll, voters[i], 2, choices[i]);
            vm.prank(voters[i]);
            scheme.castBallot(TAKEOVER, tToken, tId, ballot);
        }
        Vm.Log[] memory logs = vm.getRecordedLogs();

        vm.warp(gov.getProposal(tId).end + 1);
        gov.closeProposal(tId);
        (bytes memory proof, uint64[] memory counts,) =
            _prove(_request(TAKEOVER, tToken, tId, 2, _ballotsFromLogs(logs, tId)));
        uint64[] memory submitted = new uint64[](2);
        (submitted[0], submitted[1]) = (counts[0], counts[1]);
        scheme.submitTally(TAKEOVER, tToken, tId, abi.encode(submitted), proof);
        gov.recordTally(tId);
        ITakeoverGovernor.Proposal memory pr = gov.getProposal(tId);
        assertEq(pr.forWeight, submitted[1]);
        assertEq(pr.againstWeight, submitted[0]);
        assertEq(uint8(gov.state(tId)), uint8(ITakeoverGovernor.State.Succeeded), "passed");
        gov.execute(tId);
        assertEq(PROFILES.controllerOf(tToken), voters[0], "controller handed over");
    }
}
