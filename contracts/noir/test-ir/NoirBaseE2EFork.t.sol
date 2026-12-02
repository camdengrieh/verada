// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm, console2} from "forge-std/Test.sol";

import {CauseCatalog} from "../../src/CauseCatalog.sol";
import {CauseRegistry} from "../../src/CauseRegistry.sol";
import {EpochGovernor} from "../../src/EpochGovernor.sol";
import {RotationGovernor} from "../../src/RotationGovernor.sol";
import {VaradaToken} from "../../src/VaradaToken.sol";
import {NoirBallotChain} from "../../src/governance/NoirBallotChain.sol";
import {ITallyVerifier, NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {ICauseCatalog} from "../../src/interfaces/ICauseCatalog.sol";
import {ICauseRegistry} from "../../src/interfaces/ICauseRegistry.sol";
import {IEpochGovernor} from "../../src/interfaces/IEpochGovernor.sol";
import {IRotationGovernor, RotationPeriod} from "../../src/interfaces/IRotationGovernor.sol";
import {ITokenProfileRegistry} from "../../src/interfaces/ITokenProfileRegistry.sol";
import {IOutcomeVotingScheme, IVotingScheme} from "../../src/interfaces/IVotingScheme.sol";
import {IEndaomentOrgFundFactory} from "../../src/interfaces/external/IEndaomentOrgFundFactory.sol";
import {PollScopeLib} from "../../src/libraries/PollScopeLib.sol";
import {MockProfileRegistryLite} from "../../test/mocks/GovernanceMocks.sol";
import {BallotLog} from "../../test/utils/BallotLog.sol";
import {CatalogFixture, CatalogPublish} from "../../test/utils/CatalogFixture.sol";

interface IGasPriceOracle {
    function getL1Fee(bytes memory data) external view returns (uint256);
}

/// @notice Base (8453) mainnet-fork rehearsal: the real EpochGovernor (32-option ballot) and
///         RotationGovernor (outcome poll) deployed fresh on a Base fork against the Noir scheme,
///         the real Endaoment org factory on Base for the winner, ballots built by the ballot
///         program and tally proofs from native bb through `vm.ffi`. Logs Base fees from the
///         fork's base fee and the L1 data fee oracle.
///         Needs `FOUNDRY_PROFILE=noir forge build` first (the verifier artifact),
///         `nargo compile --workspace` in circuits/voting and `npm ci` in circuits/voting/js:
///         BASE_RPC_URL=https://mainnet.base.org FOUNDRY_PROFILE=noir-ir \
///           forge test --ffi --match-contract NoirBaseE2EFork -vv
contract NoirBaseE2EForkTest is Test, BallotLog {
    address internal constant ENDAOMENT_FACTORY = 0x10fD9348136dCea154F752fe0B6dB45Fc298A589;
    IGasPriceOracle internal constant ORACLE =
        IGasPriceOracle(0x420000000000000000000000000000000000000F);
    /// @dev TEST decryptor key (circuits/voting/js/fixtures.mjs).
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

    address internal owner = makeAddr("owner");
    address internal factory = makeAddr("factory");
    NoirVotingScheme internal scheme;
    CauseRegistry internal registry;
    MockProfileRegistryLite internal profiles;
    uint256 internal pkx;
    uint256 internal pky;
    address[5] internal voters;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 8453, "Base mainnet fork");
        _recordBallots();
        string memory fx = vm.readFile("noir/test/fixtures/noir-voting.json");
        pkx = vm.parseJsonUint(fx, ".pk.x");
        pky = vm.parseJsonUint(fx, ".pk.y");

        address verifier = _deployVerifier();
        scheme = new NoirVotingScheme(owner, ITallyVerifier(verifier), new NoirBallotChain());
        vm.startPrank(owner);
        scheme.setDefaultKey(scheme.addKey(pkx, pky, keccak256("base fork test key")));
        vm.stopPrank();
        registry = new CauseRegistry(owner, IEndaomentOrgFundFactory(ENDAOMENT_FACTORY));
        profiles = new MockProfileRegistryLite();
        for (uint256 i; i < voters.length; ++i) {
            voters[i] = address(uint160(0x5000 + i));
        }
    }

    // ---- helpers (same bridge as the Ethereum fork test)

    /// @dev The bb ZK verifier calls an external library (`ZKTranscriptLib`); deploy it and
    ///      link the verifier's creation code, both from the noir profile's artifacts.
    function _deployVerifier() internal returns (address verifier) {
        address lib = deployCode("out-noir/TallyVerifier.sol/ZKTranscriptLib.json");
        string memory art = vm.readFile("out-noir/TallyVerifier.sol/TallyVerifier.json");
        string memory code = vm.parseJsonString(art, ".bytecode.object");
        string memory addr = vm.replace(vm.toLowercase(vm.toString(lib)), "0x", "");
        bytes memory init =
            vm.parseBytes(vm.replace(code, "__$738c3058582a04ae6cca25bcd935c9fa68$__", addr));
        assembly {
            verifier := create(0, add(init, 0x20), mload(init))
        }
        require(verifier != address(0), "verifier deploy");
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

    function _ballotsFromLogs(Vm.Log[] memory logs, uint256 scope)
        internal
        view
        returns (Ballot[] memory out)
    {
        bytes32 castTopic = IVotingScheme.BallotCast.selector;
        bytes32 ctTopic = NoirVotingScheme.BallotCiphertext.selector;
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
                (out[k].voter, out[k].weight,) = abi.decode(l.data, (address, uint64, bytes32));
            } else if (l.topics[0] == ctTopic) {
                (, out[k].ex, out[k].ey, out[k].c) =
                    abi.decode(l.data, (uint256, uint256, uint256, uint256));
                ++k;
            }
        }
    }

    function _request(address governor, address token, uint256 scope, uint8 n, Ballot[] memory b)
        internal
        view
        returns (TallyRequest memory q)
    {
        q.poll = scheme.pollId(governor, token, scope);
        (q.pkx, q.pky, q.sk, q.optionCount) = (pkx, pky, SK, n);
        q.chainIn = q.poll;
        q.finalize = true;
        q.ballots = b;
        q.prevCounts = new uint64[](0);
    }

    /// @dev Base fee of a transaction: L2 execution at the fork's base fee plus a 0.001 gwei
    ///      tip, and the L1 data fee the oracle charges for `data` (the calldata).
    function _baseFee(string memory what, uint256 gasUsed, bytes memory data) internal view {
        uint256 l2 = (gasUsed + 21_000) * (block.basefee + 1e6);
        uint256 l1 = ORACLE.getL1Fee(data);
        console2.log(what);
        console2.log("  gas (execution)", gasUsed);
        console2.log("  L2 fee wei", l2);
        console2.log("  L1 data fee wei", l1);
        console2.log("  total wei", l2 + l1);
    }

    // ---- EpochGovernor: 32-option catalogue ballot, tally poll

    function test_base_epoch32Options() public {
        vm.warp(block.timestamp + 1);
        VaradaToken token = new VaradaToken("Base Noir", "BNOIR", "ipfs://m", makeAddr("c"), factory);
        for (uint256 i; i < voters.length; ++i) {
            vm.prank(factory);
            token.transfer(voters[i], (i + 1) * 1_000_000e18);
        }
        vm.warp(block.timestamp + 7 days);

        CatalogFixture cat = new CatalogFixture();
        for (uint256 i; i < 40; ++i) {
            cat.add(cat.bucketOf(2, 0), keccak256(abi.encode("base org", i)));
        }
        cat.publish();
        EpochGovernor gov = new EpochGovernor(
            owner,
            registry,
            ICauseCatalog(address(cat.catalog())),
            IVotingScheme(address(scheme)),
            ITokenProfileRegistry(address(profiles))
        );
        profiles.register(address(token), makeAddr("c"));
        profiles.setFocus(address(token), uint64(1) << 2, uint16(1));
        vm.startPrank(owner);
        scheme.setGovernor(address(gov), true);
        gov.setFactory(factory);
        registry.setMaterializer(address(gov), true);
        vm.stopPrank();
        vm.prank(factory);
        gov.registerToken(address(token));

        uint256 epoch = gov.currentEpoch() + 1;
        vm.warp(gov.epochStart(epoch));
        gov.prepareBallot(
            address(token),
            epoch,
            cat.draws(gov, registry, address(token), epoch, uint64(1) << 2, 1)
        );
        bytes32[] memory opts = _options(address(gov), address(token), epoch);
        assertEq(opts.length, 32, "32 options");
        vm.warp(gov.votingOpensAt(epoch));

        // Weights 1M..5M; options 31 (1M + 4M), 3 (2M + 3M) and 17 (5M) tie: lowest index wins.
        uint8[5] memory choices = [31, 3, 3, 31, 17];
        uint256 poll = scheme.pollId(address(gov), address(token), epoch);
        vm.recordLogs();
        for (uint256 i; i < voters.length; ++i) {
            bytes memory ballot = _ballot(poll, voters[i], 32, choices[i]);
            bytes memory data = abi.encodeCall(
                scheme.castBallot, (address(gov), address(token), epoch, ballot)
            );
            vm.prank(voters[i]);
            uint256 g = gasleft();
            scheme.castBallot(address(gov), address(token), epoch, ballot);
            if (i == 0 || i == voters.length - 1) _baseFee("castBallot (Base)", g - gasleft(), data);
        }
        Vm.Log[] memory logs = vm.getRecordedLogs();

        vm.warp(gov.epochStart(epoch + 1));
        gov.closeEpoch(address(token), epoch);
        (bytes memory proof, uint64[] memory counts,) = _prove(
            _request(address(gov), address(token), epoch, 32, _ballotsFromLogs(logs, epoch))
        );
        uint64[] memory submitted = new uint64[](32);
        for (uint256 i; i < 32; ++i) {
            submitted[i] = counts[i];
        }
        bytes memory tallyData = abi.encodeCall(
            scheme.submitTally,
            (address(gov), address(token), epoch, abi.encode(submitted), proof)
        );
        uint256 g2 = gasleft();
        scheme.submitTally(address(gov), address(token), epoch, abi.encode(submitted), proof);
        _baseFee("submitTally (Base, 32 options)", g2 - gasleft(), tallyData);

        gov.finalizeEpoch(address(token), epoch, _orgIds(address(gov), address(token), epoch));
        assertEq(gov.tally(address(token), epoch, opts[31]), 5_000_000);
        assertEq(gov.tally(address(token), epoch, opts[3]), 5_000_000);
        assertEq(gov.tally(address(token), epoch, opts[17]), 5_000_000);
        assertEq(gov.winningCause(address(token), epoch), opts[3], "tie to the lowest index");
        // The winner is materialized to its real Endaoment org address on Base.
        assertEq(
            registry.getCause(opts[3]).orgAddress,
            IEndaomentOrgFundFactory(ENDAOMENT_FACTORY)
                .computeOrgAddress(_orgIds(address(gov), address(token), epoch)[3])
        );
    }

    // ---- RotationGovernor: outcome poll with the live counted weight (10M)

    function test_base_rotationOutcome() public {
        vm.warp(block.timestamp + 1);
        bytes32[] memory poolOrgs = new bytes32[](3);
        bytes32[] memory causeIds = new bytes32[](3);
        vm.startPrank(owner);
        for (uint256 i; i < 3; ++i) {
            poolOrgs[i] = bytes32(uint256(1000 + i));
            causeIds[i] = registry.causeIdOf(poolOrgs[i]);
            registry.addCause(
                causeIds[i],
                poolOrgs[i],
                IEndaomentOrgFundFactory(ENDAOMENT_FACTORY).computeOrgAddress(poolOrgs[i]),
                ""
            );
        }
        vm.stopPrank();
        CauseCatalog catalog = new CauseCatalog(address(this));
        bytes32[] memory poolLeaves = CatalogPublish.publish(catalog, poolOrgs);
        address pm = makeAddr("poolManager");
        RotationGovernor gov = new RotationGovernor(
            address(this),
            ICauseRegistry(address(registry)),
            ICauseCatalog(address(catalog)),
            ITokenProfileRegistry(address(profiles)),
            pm,
            IOutcomeVotingScheme(address(scheme)),
            IRotationGovernor.Params({
                votingPeriod: 24 hours,
                executionWindow: 3 days,
                cooldown: 7 days,
                quorumBps: 1000,
                proposalThresholdBps: 50
            })
        );
        gov.setMinVoters(2);
        vm.startPrank(owner);
        scheme.setGovernor(address(gov), true);
        scheme.setMinCountedWeight(address(gov), 10_000_000);
        registry.setMaterializer(address(gov), true);
        vm.stopPrank();
        gov.setVault(address(this));

        VaradaToken vt = new VaradaToken("T", "T", "", address(this), address(this));
        uint256 unit = 1e9 * 1e18;
        vt.transfer(pm, 70 * unit);
        vt.transfer(voters[0], 20 * unit); // the whale
        vt.transfer(voters[1], 9 * unit);
        vt.transfer(voters[2], 1e18); // one token: below the counted weight
        vm.warp(block.timestamp + 7 days);
        uint256 t0 = block.timestamp;
        profiles.setFocus(address(vt), CatalogPublish.CATEGORIES, CatalogPublish.REGIONS);
        gov.registerToken(address(vt), causeIds[0], RotationPeriod.OneDay);
        profiles.register(address(vt), makeAddr("controller"));
        vm.warp(t0 + 1 days + 10);
        gov.prepareRound(address(vt), 2, CatalogPublish.allDraws(poolOrgs, poolLeaves));
        uint256 scope = PollScopeLib.encode(PollScopeLib.KIND_ROTATION, 2);
        (,,,,,, bytes32[] memory options) = gov.roundOf(address(vt), 2);

        uint256 poll = scheme.pollId(address(gov), address(vt), scope);
        uint8[3] memory choices = [uint8(2), 1, 1];
        vm.recordLogs();
        for (uint256 i; i < 3; ++i) {
            bytes memory ballot = _ballot(poll, voters[i], uint8(options.length), choices[i]);
            vm.prank(voters[i]);
            scheme.castBallot(address(gov), address(vt), scope, ballot);
        }
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (,, uint40 end,,,,) = gov.roundOf(address(vt), 2);
        vm.warp(end);
        gov.closeRound(address(vt), 2);

        TallyRequest memory q = _request(
            address(gov), address(vt), scope, uint8(options.length), _ballotsFromLogs(logs, scope)
        );
        (q.outcome, q.minCounted, q.minWeight, q.minBallots) = (true, 10_000_000, 1, 2);
        (bytes memory proof,, uint8 winner) = _prove(q);
        assertEq(winner, 2, "20B beats 9B + 1");
        bytes memory data = abi.encodeCall(
            scheme.submitOutcome, (address(gov), address(vt), scope, abi.encode(uint256(winner)), proof)
        );
        uint256 g = gasleft();
        scheme.submitOutcome(address(gov), address(vt), scope, abi.encode(uint256(winner)), proof);
        _baseFee("submitOutcome (Base)", g - gasleft(), data);

        gov.finalizeRound(address(vt), 2);
        (IRotationGovernor.RoundStatus st,,,, bytes32 won,,) = gov.roundOf(address(vt), 2);
        assertEq(uint8(st), uint8(IRotationGovernor.RoundStatus.Applied));
        assertEq(won, options[2]);
    }
}
