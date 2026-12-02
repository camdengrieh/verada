// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Test} from "forge-std/Test.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";

import {DeployBase} from "../../script/DeployBase.s.sol";
import {CauseRegistry} from "../../src/CauseRegistry.sol";
import {CuratorRegistry} from "../../src/CuratorRegistry.sol";
import {DonationDistributor} from "../../src/DonationDistributor.sol";
import {EpochGovernor} from "../../src/EpochGovernor.sol";
import {FeeConsolidator} from "../../src/FeeConsolidator.sol";
import {FeeConsolidatorV3} from "../../src/FeeConsolidatorV3.sol";
import {FeeVault} from "../../src/FeeVault.sol";
import {LiveDonationVault} from "../../src/LiveDonationVault.sol";
import {RotationGovernor} from "../../src/RotationGovernor.sol";
import {TakeoverGovernor} from "../../src/TakeoverGovernor.sol";
import {TokenProfileRegistry} from "../../src/TokenProfileRegistry.sol";
import {VaradaFactory} from "../../src/VaradaFactory.sol";
import {VaradaHook} from "../../src/VaradaHook.sol";
import {VaradaLiveHook} from "../../src/VaradaLiveHook.sol";
import {VaradaLpLocker} from "../../src/VaradaLpLocker.sol";
import {NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {ITakeoverGovernor} from "../../src/interfaces/ITakeoverGovernor.sol";
import {DnsNameLib} from "../../src/libraries/DnsNameLib.sol";
import {PollScopeLib} from "../../src/libraries/PollScopeLib.sol";

/// @notice Base mainnet-fork rehearsal of `DeployBase`: the full weekly + live system with the
///         Noir voting scheme, deployed by the real deployer address with the real decryptor
///         public key, then every wiring call, the hook address flags, live mode, the written
///         deployment files and opening a poll on the scheme (the default key is set).
///         Quote assets and launches are out of scope here. Skipped when BASE_RPC_URL is unset:
///         BASE_RPC_URL=https://mainnet.base.org forge test --match-contract DeployBaseForkTest -vv
contract DeployBaseForkTest is Test, DeployBase {
    address internal constant DEPLOYER = 0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE;
    uint256 internal constant PK_X =
        0x2256777c4da8e9bc8cc7801092436456dc7cba8f6b4f91204b34d6b2cc8d85ff;
    uint256 internal constant PK_Y =
        0x13a5df3a44f8e1264605a7d3528d540e69e459c4b836477b309b484cc6234815;

    Deployment internal d;
    LiveDeployment internal l;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 8453, "Base mainnet fork");
    }

    function _config(address owner_) internal pure returns (Config memory) {
        return Config({
            owner: owner_,
            platformTreasury: DEPLOYER,
            siteSwarmRef: bytes32(0),
            noirPkX: PK_X,
            noirPkY: PK_Y,
            noirKeyCustody: DEFAULT_KEY_CUSTODY
        });
    }

    function _deploy(address owner_) internal {
        vm.startBroadcast(DEPLOYER);
        (d, l) = deployAll(_config(owner_), DEPLOYER);
        vm.stopBroadcast();
    }

    // ------------------------------------------------------------------ wiring

    function test_wiring() public {
        _deploy(DEPLOYER);

        // Hooks: mined addresses carry exactly the permission flags, immutables point home.
        assertEq(uint160(d.hook) & Hooks.ALL_HOOK_MASK, HOOK_FLAGS, "hook flags");
        assertEq(uint160(l.liveHook) & Hooks.ALL_HOOK_MASK, LIVE_HOOK_FLAGS, "live hook flags");
        assertEq(address(VaradaHook(d.hook).poolManager()), POOL_MANAGER);
        assertEq(VaradaHook(d.hook).factory(), d.factory);
        assertEq(VaradaHook(d.hook).feeConsolidator(), d.feeConsolidator);
        VaradaLiveHook lh = VaradaLiveHook(payable(l.liveHook));
        assertEq(lh.factory(), d.factory);
        assertEq(address(lh.consolidator()), d.feeConsolidator);
        assertEq(address(lh.rotationGovernor()), l.rotationGovernor);
        assertEq(lh.vault(), l.liveVault);
        assertEq(lh.usdc(), USDC);

        // Factory, weekly and live.
        VaradaFactory factory = VaradaFactory(d.factory);
        assertEq(address(factory.poolManager()), POOL_MANAGER);
        assertEq(address(factory.positionManager()), POSITION_MANAGER);
        assertEq(address(factory.hook()), d.hook);
        assertEq(address(factory.locker()), d.lpLocker);
        assertEq(address(factory.feeVault()), d.feeVault);
        assertEq(address(factory.governor()), d.epochGovernor);
        assertEq(factory.profileRegistry(), d.profileRegistry);
        assertEq(factory.deployer(), DEPLOYER);
        assertEq(factory.liveHook(), l.liveHook, "live mode configured");
        assertEq(factory.liveVault(), l.liveVault, "live mode configured");

        // Locker.
        assertEq(VaradaLpLocker(d.lpLocker).positionManager(), POSITION_MANAGER);
        assertEq(address(VaradaLpLocker(d.lpLocker).feeConsolidator()), d.feeConsolidator);
        assertEq(VaradaLpLocker(d.lpLocker).factory(), d.factory);

        // Weekly vault and distributor.
        FeeVault vault = FeeVault(d.feeVault);
        assertEq(vault.factory(), d.factory);
        assertEq(vault.platformTreasury(), DEPLOYER);
        assertEq(address(vault.governor()), d.epochGovernor);
        assertEq(vault.distributor(), d.donationDistributor);
        assertEq(vault.settlementAsset(), USDC);
        assertEq(vault.consolidator(), d.feeConsolidator);
        assertEq(address(vault.lpLocker()), d.lpLocker);
        assertEq(vault.settleGrace(), 45 minutes);
        assertEq(DonationDistributor(payable(d.donationDistributor)).feeVault(), d.feeVault);
        assertEq(
            address(DonationDistributor(payable(d.donationDistributor)).endaomentFactory()),
            ENDAOMENT_FACTORY
        );

        // Consolidator: hook, sources (weekly + live), v3 executor on the Base v3 factory.
        FeeConsolidatorV3 cons = FeeConsolidatorV3(payable(d.feeConsolidator));
        assertEq(address(cons.poolManager()), POOL_MANAGER);
        assertEq(address(cons.quoteRegistry()), d.quoteRegistry);
        assertEq(address(cons.vault()), d.feeVault);
        assertEq(cons.weth(), WETH);
        assertEq(cons.settlementAsset(), USDC);
        assertEq(cons.maxSlippageBps(), MAX_SLIPPAGE_BPS);
        assertEq(cons.maxDeviationTicks(), MAX_DEVIATION_TICKS);
        assertEq(cons.hook(), d.hook);
        assertTrue(cons.isSource(d.hook), "source hook");
        assertTrue(cons.isSource(d.lpLocker), "source locker");
        assertTrue(cons.isSource(d.donationDistributor), "source distributor");
        assertTrue(cons.isSource(l.liveHook), "source live hook");
        assertTrue(cons.isSource(l.liveVault), "source live vault");
        assertEq(address(cons.executor().factory()), UNISWAP_V3_FACTORY, "Base v3 factory");
        assertEq(cons.executor().consolidator(), d.feeConsolidator);

        // Epoch governor: 45-minute test cycle, factory, curators, scheme.
        EpochGovernor gov = EpochGovernor(d.epochGovernor);
        assertEq(gov.epochLength(), 45 minutes);
        assertEq(gov.votingWindow(), 15 minutes);
        assertEq(gov.holdWindow(), 30 minutes);
        assertEq(gov.factory(), d.factory);
        assertEq(address(gov.curators()), d.curatorRegistry);
        assertEq(gov.scheme(), d.votingScheme);
        assertEq(address(gov.registry()), d.causeRegistry);
        assertEq(address(gov.profileRegistry()), d.profileRegistry);

        // Cause registry, curators, profiles.
        CauseRegistry registry = CauseRegistry(d.causeRegistry);
        assertEq(address(registry.endaomentFactory()), ENDAOMENT_FACTORY);
        assertTrue(registry.isMaterializer(d.epochGovernor), "materializer epoch");
        assertTrue(registry.isMaterializer(l.rotationGovernor), "materializer rotation");
        CuratorRegistry curators = CuratorRegistry(d.curatorRegistry);
        assertEq(address(curators.governor()), d.epochGovernor);
        assertEq(address(curators.identityRegistry()), ERC8004_IDENTITY);
        assertEq(address(curators.usdc()), USDC);
        TokenProfileRegistry profiles = TokenProfileRegistry(d.profileRegistry);
        assertEq(profiles.factory(), d.factory);
        assertEq(profiles.parentNode(), DnsNameLib.namehash(PARENT_DNS_NAME, 0));
        assertEq(profiles.governor(), d.takeoverGovernor);
        assertEq(profiles.platformAddress(), DEPLOYER);
        assertTrue(profiles.reservationOf(keccak256("agent")).reserved, "agent reserved");
        assertTrue(profiles.reservationOf(keccak256("org")).reserved, "org reserved");
        assertTrue(profiles.reservationOf(keccak256("names")).reserved, "names reserved");
        assertEq(d.resolver, address(0), "no resolver on Base");

        // Takeover governor.
        TakeoverGovernor takeover = TakeoverGovernor(d.takeoverGovernor);
        assertEq(takeover.registry(), d.profileRegistry);
        assertEq(takeover.scheme(), d.votingScheme);
        assertEq(takeover.poolManager(), POOL_MANAGER);
        ITakeoverGovernor.Params memory tp = takeover.params();
        assertEq(tp.votingPeriod, 7 days);
        assertEq(tp.quorumBps, 300);
        assertEq(tp.lookback, 7 days);

        // Rotation governor and live vault.
        RotationGovernor rot = RotationGovernor(l.rotationGovernor);
        assertEq(rot.vault(), l.liveVault);
        assertEq(address(rot.curators()), d.curatorRegistry);
        assertEq(rot.minVoters(), ROTATION_MIN_VOTERS);
        assertEq(rot.scheme(), d.votingScheme);
        assertEq(rot.poolManager(), POOL_MANAGER);
        LiveDonationVault lv = LiveDonationVault(payable(l.liveVault));
        assertEq(lv.hook(), l.liveHook);
        assertEq(lv.factory(), d.factory);
        assertEq(lv.platformTreasury(), DEPLOYER);
        assertEq(address(lv.consolidator()), d.feeConsolidator);
        assertEq(lv.usdc(), USDC);
        assertEq(lv.weth(), WETH);

        // Noir scheme: verifier and chain, governors, counted weight, default key.
        NoirVotingScheme scheme = NoirVotingScheme(d.votingScheme);
        assertEq(address(scheme.tallyVerifier()), d.tallyVerifier);
        assertEq(address(scheme.ballotChain()), d.ballotChain);
        assertTrue(scheme.isGovernor(d.epochGovernor), "scheme epoch");
        assertTrue(scheme.isGovernor(d.takeoverGovernor), "scheme takeover");
        assertTrue(scheme.isGovernor(l.rotationGovernor), "scheme rotation");
        assertEq(scheme.minCountedWeightOf(l.rotationGovernor), ROTATION_MIN_COUNTED_WEIGHT);
        assertEq(scheme.minCountedWeightOf(d.epochGovernor), 0);
        assertEq(scheme.keyCount(), 1);
        assertEq(scheme.defaultKeyId(), d.noirKeyId);
        (uint256 kx, uint256 ky) = scheme.keys(d.noirKeyId);
        assertEq(kx, PK_X);
        assertEq(ky, PK_Y);
        // The verifier runtime embeds the deployed transcript library's address.
        assertGt(d.transcriptLib.code.length, 0);
        assertGt(d.tallyVerifier.code.length, 0);
        assertLe(d.tallyVerifier.code.length, 24_576, "EIP-170");
        assertTrue(
            vm.indexOf(
                vm.toString(d.tallyVerifier.code),
                vm.replace(vm.toLowercase(vm.toString(d.transcriptLib)), "0x", "")
            ) != type(uint256).max,
            "verifier linked to the transcript library"
        );

        // Every admin contract is owned by the deployer (OWNER == deployer: no transfer).
        address[13] memory owned = _owned();
        for (uint256 i; i < owned.length; ++i) {
            assertEq(Ownable2Step(owned[i]).owner(), DEPLOYER, "owner");
            assertEq(Ownable2Step(owned[i]).pendingOwner(), address(0), "no pending owner");
        }
    }

    // ------------------------------------------------------------------ polls

    function test_openPoll_usesDefaultKey() public {
        _deploy(DEPLOYER);
        NoirVotingScheme scheme = NoirVotingScheme(d.votingScheme);
        address token = makeAddr("token");

        vm.prank(d.epochGovernor);
        scheme.open(token, 1, 32);
        assertTrue(scheme.isOpen(d.epochGovernor, token, 1), "epoch poll open");
        assertEq(scheme.optionCountOf(d.epochGovernor, token, 1), 32);

        uint256 scope = PollScopeLib.encode(PollScopeLib.KIND_ROTATION, 2);
        vm.prank(l.rotationGovernor);
        scheme.open(token, scope, 10);
        assertTrue(scheme.isOpen(l.rotationGovernor, token, scope), "rotation poll open");

        vm.prank(d.takeoverGovernor);
        scheme.open(token, 7, 2);
        assertTrue(scheme.isOpen(d.takeoverGovernor, token, 7), "takeover poll open");

        // Not an allowlisted governor.
        vm.expectRevert();
        scheme.open(token, 1, 2);
    }

    // ------------------------------------------------------------------ hand-over path

    function test_handOver_whenOwnerDiffers() public {
        address newOwner = makeAddr("newOwner");
        _deploy(newOwner);
        address[13] memory owned = _owned();
        for (uint256 i; i < owned.length; ++i) {
            assertEq(Ownable2Step(owned[i]).owner(), DEPLOYER, "still deployer until accepted");
            assertEq(Ownable2Step(owned[i]).pendingOwner(), newOwner, "pending owner");
            vm.prank(newOwner);
            Ownable2Step(owned[i]).acceptOwnership();
            assertEq(Ownable2Step(owned[i]).owner(), newOwner);
        }
        // Live mode still configured (it is wired before ownership moves).
        assertEq(VaradaFactory(d.factory).liveHook(), l.liveHook);
    }

    // ------------------------------------------------------------------ output files

    function test_writesDeploymentFiles() public {
        _deploy(DEPLOYER);
        string memory path = "deployments/8453.json";
        string memory livePath = "deployments/8453-live.json";
        // Keep any real record intact.
        bool had = vm.exists(path);
        bool hadLive = vm.exists(livePath);
        string memory prev = had ? vm.readFile(path) : "";
        string memory prevLive = hadLive ? vm.readFile(livePath) : "";

        _write(d);
        _writeLive(l);
        string memory json = vm.readFile(path);
        string memory live = vm.readFile(livePath);
        if (had) vm.writeFile(path, prev);
        else vm.removeFile(path);
        if (hadLive) vm.writeFile(livePath, prevLive);
        else vm.removeFile(livePath);

        assertEq(vm.parseJsonUint(json, ".chainId"), 8453);
        assertEq(vm.parseJsonUint(json, ".deployBlock"), d.deployBlock);
        assertEq(vm.parseJsonAddress(json, ".factory"), d.factory);
        assertEq(vm.parseJsonAddress(json, ".hook"), d.hook);
        assertEq(vm.parseJsonAddress(json, ".lpLocker"), d.lpLocker);
        assertEq(vm.parseJsonAddress(json, ".feeVault"), d.feeVault);
        assertEq(vm.parseJsonAddress(json, ".feeConsolidator"), d.feeConsolidator);
        assertEq(vm.parseJsonAddress(json, ".quoteRegistry"), d.quoteRegistry);
        assertEq(vm.parseJsonAddress(json, ".causeRegistry"), d.causeRegistry);
        assertEq(vm.parseJsonAddress(json, ".causeCatalog"), d.causeCatalog);
        assertEq(vm.parseJsonAddress(json, ".epochGovernor"), d.epochGovernor);
        assertEq(vm.parseJsonAddress(json, ".donationDistributor"), d.donationDistributor);
        assertEq(vm.parseJsonAddress(json, ".profileRegistry"), d.profileRegistry);
        assertEq(vm.parseJsonAddress(json, ".resolver"), address(0));
        assertEq(vm.parseJsonAddress(json, ".takeoverGovernor"), d.takeoverGovernor);
        assertEq(vm.parseJsonAddress(json, ".votingScheme"), d.votingScheme);
        assertEq(vm.parseJsonAddress(json, ".curatorRegistry"), d.curatorRegistry);
        assertEq(vm.parseJsonAddress(json, ".tallyVerifier"), d.tallyVerifier);
        assertEq(vm.parseJsonAddress(json, ".ballotChain"), d.ballotChain);
        assertEq(vm.parseJsonAddress(json, ".transcriptLib"), d.transcriptLib);
        assertEq(vm.parseJsonUint(live, ".chainId"), 8453);
        assertEq(vm.parseJsonAddress(live, ".rotationGovernor"), l.rotationGovernor);
        assertEq(vm.parseJsonAddress(live, ".liveVault"), l.liveVault);
        assertEq(vm.parseJsonAddress(live, ".liveHook"), l.liveHook);
    }

    // ------------------------------------------------------------------ helpers

    function _owned() internal view returns (address[13] memory) {
        return [
            d.causeRegistry,
            d.causeCatalog,
            d.curatorRegistry,
            d.epochGovernor,
            d.donationDistributor,
            d.feeVault,
            d.quoteRegistry,
            d.feeConsolidator,
            d.profileRegistry,
            d.votingScheme,
            d.takeoverGovernor,
            l.rotationGovernor,
            l.liveVault
        ];
    }
}
