// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {IPositionManager} from "v4-periphery/interfaces/IPositionManager.sol";

import {CauseCatalog} from "../src/CauseCatalog.sol";
import {CauseRegistry} from "../src/CauseRegistry.sol";
import {CuratorRegistry} from "../src/CuratorRegistry.sol";
import {DonationDistributor} from "../src/DonationDistributor.sol";
import {EpochGovernor} from "../src/EpochGovernor.sol";
import {FeeConsolidator, IConsolidatorRegistry} from "../src/FeeConsolidator.sol";
import {FeeConsolidatorV3} from "../src/FeeConsolidatorV3.sol";
import {FeeVault} from "../src/FeeVault.sol";
import {LiveDonationVault} from "../src/LiveDonationVault.sol";
import {QuoteRegistry} from "../src/QuoteRegistry.sol";
import {RotationGovernor} from "../src/RotationGovernor.sol";
import {TakeoverGovernor} from "../src/TakeoverGovernor.sol";
import {TokenProfileRegistry} from "../src/TokenProfileRegistry.sol";
import {VaradaFactory} from "../src/VaradaFactory.sol";
import {VaradaHook} from "../src/VaradaHook.sol";
import {VaradaLiveHook} from "../src/VaradaLiveHook.sol";
import {VaradaLpLocker} from "../src/VaradaLpLocker.sol";
import {NoirBallotChain} from "../src/governance/NoirBallotChain.sol";
import {ITallyVerifier, NoirVotingScheme} from "../src/governance/NoirVotingScheme.sol";
import {ICauseCatalog} from "../src/interfaces/ICauseCatalog.sol";
import {ICauseRegistry} from "../src/interfaces/ICauseRegistry.sol";
import {ICuratorRegistry} from "../src/interfaces/ICuratorRegistry.sol";
import {IEpochGovernor} from "../src/interfaces/IEpochGovernor.sol";
import {IFeeConsolidator} from "../src/interfaces/IFeeConsolidator.sol";
import {IFeeVault} from "../src/interfaces/IFeeVault.sol";
import {ILpLocker} from "../src/interfaces/ILpLocker.sol";
import {IQuoteRegistry} from "../src/interfaces/IQuoteRegistry.sol";
import {IRotationGovernor} from "../src/interfaces/IRotationGovernor.sol";
import {ITakeoverGovernor} from "../src/interfaces/ITakeoverGovernor.sol";
import {ITokenProfileRegistry} from "../src/interfaces/ITokenProfileRegistry.sol";
import {IVaradaHook} from "../src/interfaces/IVaradaHook.sol";
import {IOutcomeVotingScheme, IVotingScheme} from "../src/interfaces/IVotingScheme.sol";
import {IERC8004IdentityRegistry} from "../src/interfaces/external/IERC8004IdentityRegistry.sol";
import {IEndaomentOrgFundFactory} from "../src/interfaces/external/IEndaomentOrgFundFactory.sol";
import {IUniswapV3Factory} from "../src/interfaces/external/IUniswapV3.sol";
import {ContenthashLib} from "../src/libraries/ContenthashLib.sol";
import {DnsNameLib} from "../src/libraries/DnsNameLib.sol";

/// @title DeployBase
/// @notice Deploys the full Varada system on Base mainnet (chain 8453, or a Base mainnet fork):
///         the weekly system exactly as `Deploy.deploy`, then live-donation mode exactly as
///         `DeployLive.deployLive`, with the Noir voting scheme (`NoirVotingScheme`, its linked
///         ZK tally verifier and the Poseidon2 `NoirBallotChain`) in place of `ZamaVotingScheme`,
///         whose constructor reverts on 8453. Mines both hook addresses and wires every role. A
///         broadcast writes `deployments/8453.json`, `deployments/8453-live.json` and
///         `deployments/8453-manifest.json`; a dry run writes only
///         `deployments/8453-manifest-dryrun.json`, so it never replaces a real record.
/// @dev Self-contained on purpose: `Deploy` / `DeployLive` carry Ethereum mainnet constants.
///
///      Environment for `run()`:
///        OWNER               final owner of the admin contracts (two-step transfer, must accept;
///                            no transfer when OWNER is the deployer); must not be zero
///        PLATFORM_TREASURY   receiver of the platform fee share (weekly and live vaults) and the
///                            profile registry's platform address; must not be zero
///        CONFIRM_BASE_DEPLOY required to broadcast: I-HAVE-RUN-THE-FORK-REHEARSAL
///        MIN_DEPLOYER_BALANCE_WEI  broadcast refuses below this deployer balance (default
///                            0.003 ether; the whole deploy costs under 0.001 ETH at Base fees);
///                            a dry run only logs the shortfall
///        GIT_COMMIT          optional, recorded in the manifest
///        NOIR_PK_X/NOIR_PK_Y decryptor public key (Grumpkin point) registered on the scheme and
///                            set as its default key; `open` reverts without one
///        NOIR_KEY_CUSTODY    optional bytes32 custody tag of that key (informational, emitted by
///                            `KeyAdded`); default keccak256("varada base L0 keeper key 2026-11-14")
///        SITE_SWARM_REF      optional bytes32 Swarm reference stored as the profile registry's
///                            default contenthash (parity with mainnet; ENS stays on Ethereum)
///        EPOCH_LENGTH_SECONDS / VOTING_WINDOW_SECONDS / HOLD_WINDOW_SECONDS / SETTLE_GRACE_SECONDS
///                            cycle timing, default the 45-minute test cycle (45m / 15m / 30m /
///                            45m), as in `Deploy`
///
///      Verifier bytecode. The bb ZK tally verifier needs solc 0.8.27 without via-IR, so it is not
///      part of this profile's build; its creation code and that of the external library it calls
///      (`ZKTranscriptLib`) are pinned in `script/config/noir-tally-verifier.json` (the default
///      profile may read `script/config`, not `out-noir`). The script deploys the library, links
///      its address into the verifier's placeholder and deploys the verifier, both as plain
///      CREATE transactions from the deployer. Regenerate the file after a circuit change:
///        FOUNDRY_PROFILE=noir forge build && jq -n \
///          --slurpfile lib out-noir/TallyVerifier.sol/ZKTranscriptLib.json \
///          --slurpfile ver out-noir/TallyVerifier.sol/TallyVerifier.json \
///          --arg vk "$(grep -o 'VK_HASH = 0x[0-9a-f]*' noir/src/TallyVerifier.sol | cut -d' ' -f3)" \
///          '{source: "out-noir/TallyVerifier.sol (FOUNDRY_PROFILE=noir forge build; solc 0.8.27, 1 optimizer run, no via-IR)", vkHash: $vk, transcriptLib: $lib[0].bytecode.object, tallyVerifier: $ver[0].bytecode.object}' \
///          > script/config/noir-tally-verifier.json
///
///      Example (Base fork dry run, nothing is broadcast, no record is touched):
///        OWNER=0x86Ee… PLATFORM_TREASURY=0x86Ee… NOIR_PK_X=0x… NOIR_PK_Y=0x… \
///          forge script script/DeployBase.s.sol --fork-url $BASE_RPC_URL --sender 0x86Ee…
///
///      Broadcast (fund the deployer on Base first; 0.005 ETH leaves ample headroom):
///        CONFIRM_BASE_DEPLOY=I-HAVE-RUN-THE-FORK-REHEARSAL OWNER=… PLATFORM_TREASURY=… \
///          NOIR_PK_X=0x… NOIR_PK_Y=0x… GIT_COMMIT=$(git rev-parse HEAD) \
///          forge script script/DeployBase.s.sol --rpc-url $BASE_RPC_URL --account <deployer> \
///          --broadcast --slow
///      About 60 dependent transactions: every address is predicted from the deployer nonce and
///      later transactions call earlier contracts, so `--slow` (wait for each receipt) is
///      required. After a partial failure continue with the same command plus `--resume`; a
///      fresh run does not resume, it deploys a second full system at new nonces.
///
///      Not deployed on Base: `VaradaResolver`. ENS stays on Ethereum L1 and nothing on Base calls
///      the resolver; `resolver` is written as the zero address. The `TokenProfileRegistry` (which
///      the factory needs) keeps the `varada.eth` parent node.
///
///      Manual steps after deployment (not transactions this script can send):
///        1. If OWNER is not the deployer: OWNER accepts ownership of every admin contract (every
///           address in `8453.json` except the factory, hook, locker, verifier, transcript library
///           and ballot chain, plus the rotation governor and live vault of `8453-live.json`).
///        2. The owner publishes the cause catalogue (`CauseCatalog.setVersion`), adds the Base
///           quote assets with their routes (`QuoteRegistry.addQuoteAssetWithRoute`, then
///           `FeeConsolidator.seedReferences`), adds a fallback cause and sets it
///           (`CauseRegistry.addCause`, `EpochGovernor.setDefaultCause`), registers the curator
///           agents in `CuratorRegistry` and sets `TokenProfileRegistry.setDefaultContenthash` if
///           SITE_SWARM_REF was not known at deploy time.
///        3. The tally keeper (services/publisher, `NoirTallyProver`) holds the decryptor secret
///           key of NOIR_PK and follows the epoch, rotation and takeover governors' polls on Base:
///           `submitTally` for tally polls, `submitOutcome` for the rotation governor's
///           outcome-only polls. A keeper prepares each rotation's ballot (`prepareRound` /
///           `prepareCuratedRound`) once the poll's vote window opens.
///        4. Apply for Uniswap routing allowlisting of both hook addresses.
contract DeployBase is Script {
    // Base mainnet deployments (Uniswap v4 deployments page, OP-stack predeploy WETH, Circle USDC).
    address internal constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant POSITION_MANAGER = 0x7C5f5A4bBd8fD63184577525326123B519429bDc;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @dev Endaoment's org fund factory (same address as on Ethereum mainnet).
    address internal constant ENDAOMENT_FACTORY = 0x10fD9348136dCea154F752fe0B6dB45Fc298A589;
    /// @dev Canonical Uniswap v3 factory on Base; the consolidator swaps registry v3 hops on its pools.
    address internal constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    /// @dev Consolidator guards: slippage versus spot and spot versus reference, in bps and ticks.
    uint256 internal constant MAX_SLIPPAGE_BPS = 300;
    uint256 internal constant MAX_DEVIATION_TICKS = 1500;
    /// @dev Deterministic CREATE2 deployer present on Base; used to place both hooks.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// @dev DNS wire-format encoding of `varada.eth`, the parent of every token subname.
    bytes internal constant PARENT_DNS_NAME = hex"067661726164610365746800";
    /// @dev ERC-8004 Identity Registry (same address as on Ethereum mainnet).
    address internal constant ERC8004_IDENTITY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    uint256 internal constant BASE_CHAIN_ID = 8453;

    /// @dev Pinned creation code of the ZK tally verifier and its external library.
    string internal constant VERIFIER_CONFIG = "script/config/noir-tally-verifier.json";
    /// @dev solc's link placeholder for `noir/src/TallyVerifier.sol:ZKTranscriptLib`.
    string internal constant TRANSCRIPT_LIB_PLACEHOLDER = "__$738c3058582a04ae6cca25bcd935c9fa68$__";
    bytes32 internal constant DEFAULT_KEY_CUSTODY = keccak256("varada base L0 keeper key 2026-11-14");

    uint160 internal constant HOOK_FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
            | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
    );
    /// @dev Permission flags the live hook's address must encode.
    uint160 internal constant LIVE_HOOK_FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
            | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
            | Hooks.BEFORE_DONATE_FLAG
    );
    uint256 internal constant MAX_MINING_ITERATIONS = 2_000_000;
    /// @dev Fewest ballots a rotation poll or period proposal needs to be decrypted.
    uint32 internal constant ROTATION_MIN_VOTERS = 2;
    /// @dev Smallest ballot weight (whole tokens) that counts toward `ROTATION_MIN_VOTERS`:
    ///      0.01% of the 1e11 tokens minted at launch.
    uint64 internal constant ROTATION_MIN_COUNTED_WEIGHT = 10_000_000;

    struct Config {
        address owner;
        address platformTreasury;
        /// @dev Swarm reference of the site feed manifest; zero leaves the contenthash unset.
        bytes32 siteSwarmRef;
        uint256 noirPkX;
        uint256 noirPkY;
        bytes32 noirKeyCustody;
    }

    struct Deployment {
        address factory;
        address hook;
        address lpLocker;
        address feeVault;
        address feeConsolidator;
        address quoteRegistry;
        address causeRegistry;
        address causeCatalog;
        address epochGovernor;
        address donationDistributor;
        address profileRegistry;
        /// @dev Always zero on Base (see the contract notes).
        address resolver;
        address takeoverGovernor;
        address votingScheme;
        address curatorRegistry;
        address tallyVerifier;
        address ballotChain;
        address transcriptLib;
        uint32 noirKeyId;
        uint256 deployBlock;
    }

    struct LiveDeployment {
        address rotationGovernor;
        address liveVault;
        address liveHook;
    }

    struct NoirStack {
        address transcriptLib;
        address tallyVerifier;
        address ballotChain;
        NoirVotingScheme scheme;
    }

    error WrongChain(uint256 chainId);
    error MissingContract(address account);
    error AddressMismatch(string name, address expected, address actual);
    error HookMiningFailed();
    error LiveHookMiningFailed();
    error HookDeploymentFailed();
    error VerifierLinkFailed();
    error CodeDeploymentFailed(string name);
    error ConfirmationMissing();
    error DeployerUnderfunded(uint256 balance, uint256 required);
    error OwnerIsZero();

    bytes32 internal constant CONFIRMATION = keccak256("I-HAVE-RUN-THE-FORK-REHEARSAL");

    /// @notice Entry point: the full Base system with live-donation mode.
    function run() external returns (Deployment memory d, LiveDeployment memory l) {
        Config memory cfg = Config({
            owner: vm.envAddress("OWNER"),
            platformTreasury: vm.envAddress("PLATFORM_TREASURY"),
            siteSwarmRef: vm.envOr("SITE_SWARM_REF", bytes32(0)),
            noirPkX: vm.envUint("NOIR_PK_X"),
            noirPkY: vm.envUint("NOIR_PK_Y"),
            noirKeyCustody: vm.envOr("NOIR_KEY_CUSTODY", DEFAULT_KEY_CUSTODY)
        });

        if (cfg.owner == address(0) || cfg.platformTreasury == address(0)) revert OwnerIsZero();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)
            || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        if (
            broadcasting
                && keccak256(bytes(vm.envOr("CONFIRM_BASE_DEPLOY", string("")))) != CONFIRMATION
        ) {
            revert ConfirmationMissing();
        }

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        uint256 minBalance = vm.envOr("MIN_DEPLOYER_BALANCE_WEI", uint256(0.003 ether));
        if (deployer.balance < minBalance) {
            // A dry run still simulates (the fork does not charge the deployer), but says so.
            if (broadcasting) revert DeployerUnderfunded(deployer.balance, minBalance);
            console2.log("WARNING deployer below MIN_DEPLOYER_BALANCE_WEI; fund before broadcast");
        }
        console2.log("mode", broadcasting ? "BROADCAST" : "DRY RUN (nothing is sent)");
        console2.log("deployer", deployer);
        console2.log("deployer balance (wei)", deployer.balance);
        console2.log("deployer nonce", vm.getNonce(deployer));

        (d, l) = deployAll(cfg, deployer);
        vm.stopBroadcast();

        // A dry run never touches the deployment records a real run left behind: only a
        // broadcast writes `8453.json` and `8453-live.json` (as `DeployV3Routes`).
        if (broadcasting) {
            _write(d);
            _writeLive(l);
        }
        _log(d, l);
        _writeManifest(d, l, cfg, deployer, broadcasting);
    }

    /// @notice Initial takeover parameters (as `Deploy.defaultTakeoverParams`).
    function defaultTakeoverParams() public pure returns (ITakeoverGovernor.Params memory) {
        return ITakeoverGovernor.Params({
            votingPeriod: 7 days,
            executionWindow: 7 days,
            cooldown: 14 days,
            minTokenAge: 14 days,
            quorumBps: 300,
            proposalThresholdBps: 25,
            lookback: 7 days
        });
    }

    /// @notice Initial period-change parameters (as `DeployLive.defaultRotationParams`).
    function defaultRotationParams() public pure returns (IRotationGovernor.Params memory) {
        return IRotationGovernor.Params({
            votingPeriod: 24 hours,
            executionWindow: 3 days,
            cooldown: 7 days,
            quorumBps: 1000,
            proposalThresholdBps: 50
        });
    }

    /// @notice Deploys the weekly system and live mode, then starts the hand-over to `cfg.owner`.
    ///         The caller must already be acting as `deployer` (broadcasting or pranking).
    function deployAll(Config memory cfg, address deployer)
        public
        returns (Deployment memory d, LiveDeployment memory l)
    {
        d = deploy(cfg, deployer);
        l = deployLive(d, cfg.platformTreasury, deployer);

        // Same two-step hand-over as `DeployLive`: the weekly admin contracts plus the two live ones.
        if (cfg.owner != deployer) {
            _handOver(d, cfg.owner);
            Ownable(l.rotationGovernor).transferOwnership(cfg.owner);
            Ownable(l.liveVault).transferOwnership(cfg.owner);
        }
    }

    /// @notice Deploys and wires the weekly system with the deployer as interim owner (as
    ///         `Deploy.deploy` with `owner == deployer`, the Noir stack replacing the Zama scheme).
    function deploy(Config memory cfg, address deployer) public returns (Deployment memory d) {
        if (block.chainid != BASE_CHAIN_ID) revert WrongChain(block.chainid);
        _requireCode(POOL_MANAGER);
        _requireCode(POSITION_MANAGER);
        _requireCode(WETH);
        _requireCode(USDC);
        _requireCode(ENDAOMENT_FACTORY);
        _requireCode(CREATE2_DEPLOYER);
        _requireCode(UNISWAP_V3_FACTORY);
        _requireCode(ERC8004_IDENTITY);

        CauseRegistry registry =
            new CauseRegistry(deployer, IEndaomentOrgFundFactory(ENDAOMENT_FACTORY));
        // Empty until the owner publishes the first catalogue version; launches revert until then.
        CauseCatalog catalog = new CauseCatalog(deployer);
        QuoteRegistry quotes = new QuoteRegistry(deployer, USDC, WETH);
        // The Noir stack takes four deployer nonces (library, verifier, chain, scheme), all before
        // the nonce snapshot below, so the predicted offsets are those of `Deploy`.
        NoirStack memory noir = _deployNoir(deployer);
        NoirVotingScheme scheme = noir.scheme;
        uint32 keyId = scheme.addKey(cfg.noirPkX, cfg.noirPkY, cfg.noirKeyCustody);
        scheme.setDefaultKey(keyId);

        // Same nonce-predicted immutables as `Deploy`: profile registry, governor, distributor,
        // vault, consolidator, hook (through the CREATE2 deployer), locker, factory.
        uint64 nonce = vm.getNonce(deployer);
        address profileRegistryAddr = vm.computeCreateAddress(deployer, nonce);
        address vaultAddr = vm.computeCreateAddress(deployer, nonce + 3);
        address consolidatorAddr = vm.computeCreateAddress(deployer, nonce + 4);
        address lockerAddr = vm.computeCreateAddress(deployer, nonce + 6);
        address factoryAddr = vm.computeCreateAddress(deployer, nonce + 7);

        TokenProfileRegistry profiles = new TokenProfileRegistry(
            deployer, factoryAddr, DnsNameLib.namehash(PARENT_DNS_NAME, 0)
        );
        _expect("profileRegistry", profileRegistryAddr, address(profiles));

        EpochGovernor governor = new EpochGovernor(
            deployer,
            ICauseRegistry(address(registry)),
            ICauseCatalog(address(catalog)),
            IVotingScheme(address(scheme)),
            ITokenProfileRegistry(address(profiles))
        );
        DonationDistributor distributor = new DonationDistributor(
            deployer,
            IEpochGovernor(address(governor)),
            ICauseRegistry(address(registry)),
            IEndaomentOrgFundFactory(ENDAOMENT_FACTORY)
        );

        FeeVault vault = new FeeVault(
            deployer,
            factoryAddr,
            cfg.platformTreasury,
            IEpochGovernor(address(governor)),
            address(distributor),
            USDC
        );
        _expect("feeVault", vaultAddr, address(vault));

        // The v3-capable consolidator deploys its own V3SwapExecutor (a CREATE from the
        // consolidator, so the deployer's nonce sequence is unchanged).
        FeeConsolidator consolidator = new FeeConsolidatorV3(
            deployer,
            IPoolManager(POOL_MANAGER),
            IConsolidatorRegistry(address(quotes)),
            IFeeVault(address(vault)),
            WETH,
            MAX_SLIPPAGE_BPS,
            MAX_DEVIATION_TICKS,
            IUniswapV3Factory(UNISWAP_V3_FACTORY)
        );
        _expect("feeConsolidator", consolidatorAddr, address(consolidator));

        bytes memory hookInit = abi.encodePacked(
            type(VaradaHook).creationCode, abi.encode(POOL_MANAGER, factoryAddr, consolidatorAddr)
        );
        (address hookAddr, bytes32 hookSalt) = _mineHook(hookInit, HOOK_FLAGS);
        _deployHook(hookSalt, hookInit, hookAddr);

        VaradaLpLocker locker = new VaradaLpLocker(
            POSITION_MANAGER, IFeeConsolidator(address(consolidator)), factoryAddr
        );
        _expect("lpLocker", lockerAddr, address(locker));

        VaradaFactory factory = new VaradaFactory(
            IPoolManager(POOL_MANAGER),
            IPositionManager(POSITION_MANAGER),
            IQuoteRegistry(address(quotes)),
            IVaradaHook(hookAddr),
            ILpLocker(address(locker)),
            IFeeVault(address(vault)),
            IEpochGovernor(address(governor)),
            ITokenProfileRegistry(address(profiles))
        );
        _expect("factory", factoryAddr, address(factory));

        CuratorRegistry curators = new CuratorRegistry(
            deployer,
            IERC8004IdentityRegistry(ERC8004_IDENTITY),
            ICauseCatalog(address(catalog)),
            ICauseRegistry(address(registry)),
            IEndaomentOrgFundFactory(ENDAOMENT_FACTORY),
            IERC20(USDC),
            ITokenProfileRegistry(address(profiles))
        );

        // No VaradaResolver on Base (ENS is on Ethereum L1). The pool manager's balance is
        // excluded from the circulating supply the takeover quorum is measured against.
        TakeoverGovernor takeover = new TakeoverGovernor(
            deployer,
            ITokenProfileRegistry(address(profiles)),
            IVotingScheme(address(scheme)),
            defaultTakeoverParams(),
            POOL_MANAGER
        );

        // Cycle timing, as `Deploy`: must run before any token registers and before
        // `setCuratorRegistry` (which caches the epoch length).
        governor.setEpochSchedule(
            vm.envOr("EPOCH_LENGTH_SECONDS", uint256(45 minutes)),
            vm.envOr("VOTING_WINDOW_SECONDS", uint256(15 minutes)),
            vm.envOr("HOLD_WINDOW_SECONDS", uint256(30 minutes))
        );
        vault.setSettleGrace(vm.envOr("SETTLE_GRACE_SECONDS", uint256(45 minutes)));

        // Wiring (as `Deploy`).
        governor.setFactory(address(factory));
        governor.setCuratorRegistry(ICuratorRegistry(address(curators)));
        curators.setGovernor(IEpochGovernor(address(governor)));
        profiles.setReservation(keccak256("agent"), true, address(0));
        profiles.setReservation(keccak256("org"), true, address(0));
        profiles.setReservation(keccak256("names"), true, address(0));
        registry.setMaterializer(address(governor), true);
        distributor.setFeeVault(address(vault));
        vault.setConsolidator(address(consolidator));
        vault.setLpLocker(ILpLocker(address(locker)));
        consolidator.setHook(hookAddr);
        consolidator.setSource(address(locker), true);
        consolidator.setSource(address(distributor), true);
        scheme.setGovernor(address(governor), true);
        scheme.setGovernor(address(takeover), true);
        profiles.setGovernor(address(takeover));
        profiles.setPlatformAddress(cfg.platformTreasury);
        if (cfg.siteSwarmRef != bytes32(0)) {
            profiles.setDefaultContenthash(ContenthashLib.swarm(cfg.siteSwarmRef));
        }

        d = Deployment({
            factory: address(factory),
            hook: hookAddr,
            lpLocker: address(locker),
            feeVault: address(vault),
            feeConsolidator: address(consolidator),
            quoteRegistry: address(quotes),
            causeRegistry: address(registry),
            causeCatalog: address(catalog),
            epochGovernor: address(governor),
            donationDistributor: address(distributor),
            profileRegistry: address(profiles),
            resolver: address(0),
            takeoverGovernor: address(takeover),
            votingScheme: address(scheme),
            curatorRegistry: address(curators),
            tallyVerifier: noir.tallyVerifier,
            ballotChain: noir.ballotChain,
            transcriptLib: noir.transcriptLib,
            noirKeyId: keyId,
            deployBlock: block.number
        });
    }

    /// @notice Deploys and wires live-donation mode on top of `d` (as `DeployLive.deployLive`).
    ///         `deployer` must be the factory deployer and still own the consolidator, the voting
    ///         scheme and the cause registry.
    function deployLive(Deployment memory d, address platformTreasury, address deployer)
        public
        returns (LiveDeployment memory l)
    {
        RotationGovernor gov = new RotationGovernor(
            deployer,
            ICauseRegistry(d.causeRegistry),
            ICauseCatalog(d.causeCatalog),
            ITokenProfileRegistry(d.profileRegistry),
            POOL_MANAGER,
            IOutcomeVotingScheme(d.votingScheme),
            defaultRotationParams()
        );
        LiveDonationVault vault = new LiveDonationVault(
            deployer,
            d.factory,
            platformTreasury,
            ICauseRegistry(d.causeRegistry),
            IEndaomentOrgFundFactory(ENDAOMENT_FACTORY),
            IRotationGovernor(address(gov)),
            IPoolManager(POOL_MANAGER),
            IFeeConsolidator(d.feeConsolidator)
        );

        bytes memory hookInit = abi.encodePacked(
            type(VaradaLiveHook).creationCode,
            abi.encode(POOL_MANAGER, d.factory, d.feeConsolidator, address(gov), address(vault))
        );
        (address hookAddr, bytes32 hookSalt) = _mineHook(hookInit, LIVE_HOOK_FLAGS);
        _deployHook(hookSalt, hookInit, hookAddr);

        gov.setVault(address(vault));
        gov.setCuratorRegistry(ICuratorRegistry(d.curatorRegistry));
        CauseRegistry(d.causeRegistry).setMaterializer(address(gov), true);
        vault.setHook(hookAddr);
        FeeConsolidator(payable(d.feeConsolidator)).setSource(hookAddr, true);
        FeeConsolidator(payable(d.feeConsolidator)).setSource(address(vault), true);
        // Rotation voting: allowlisted on the scheme, two ballots per decrypted poll, and only
        // ballots of at least ROTATION_MIN_COUNTED_WEIGHT count toward them.
        gov.setMinVoters(ROTATION_MIN_VOTERS);
        NoirVotingScheme(d.votingScheme).setGovernor(address(gov), true);
        NoirVotingScheme(d.votingScheme)
            .setMinCountedWeight(address(gov), ROTATION_MIN_COUNTED_WEIGHT);
        VaradaFactory(d.factory).configureLiveMode(hookAddr, address(vault));

        l = LiveDeployment({
            rotationGovernor: address(gov), liveVault: address(vault), liveHook: hookAddr
        });
    }

    // ------------------------------------------------------------------ Noir stack

    /// @dev ZKTranscriptLib, the linked TallyVerifier, NoirBallotChain and the scheme, in that
    ///      order (four deployer nonces). The deployer is the interim owner of the scheme.
    function _deployNoir(address deployer) internal returns (NoirStack memory s) {
        string memory cfg = vm.readFile(VERIFIER_CONFIG);
        s.transcriptLib =
            _create("ZKTranscriptLib", vm.parseBytes(vm.parseJsonString(cfg, ".transcriptLib")));
        s.tallyVerifier = _create(
            "TallyVerifier",
            _link(vm.parseJsonString(cfg, ".tallyVerifier"), s.transcriptLib)
        );
        s.ballotChain = address(new NoirBallotChain());
        s.scheme = new NoirVotingScheme(
            deployer, ITallyVerifier(s.tallyVerifier), NoirBallotChain(s.ballotChain)
        );
    }

    /// @dev Replaces the single library placeholder of `code` (hex) with `lib`.
    function _link(string memory code, address lib) internal pure returns (bytes memory) {
        string[] memory parts = vm.split(code, TRANSCRIPT_LIB_PLACEHOLDER);
        if (parts.length != 2) revert VerifierLinkFailed();
        string memory linked = string.concat(
            parts[0], vm.replace(vm.toLowercase(vm.toString(lib)), "0x", ""), parts[1]
        );
        if (vm.indexOf(linked, "__$") != type(uint256).max) revert VerifierLinkFailed();
        return vm.parseBytes(linked);
    }

    function _create(string memory name, bytes memory initCode) internal returns (address a) {
        assembly ("memory-safe") {
            a := create(0, add(initCode, 0x20), mload(initCode))
        }
        if (a == address(0) || a.code.length == 0) revert CodeDeploymentFailed(name);
    }

    // ------------------------------------------------------------------ hand-over

    /// @dev Starts the two-step ownership transfer of every owned weekly contract (as `Deploy`).
    function _handOver(Deployment memory d, address newOwner) internal {
        address[11] memory owned = [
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
            d.takeoverGovernor
        ];
        for (uint256 i; i < owned.length; ++i) {
            Ownable(owned[i]).transferOwnership(newOwner);
        }
    }

    // ------------------------------------------------------------------ hook mining

    function _mineHook(bytes memory initCode, uint160 flags)
        internal
        pure
        returns (address hook, bytes32 salt)
    {
        bytes32 initCodeHash = keccak256(initCode);
        uint160 mask = Hooks.ALL_HOOK_MASK;
        for (uint256 i; i < MAX_MINING_ITERATIONS; ++i) {
            salt = bytes32(i);
            hook = address(
                uint160(
                    uint256(
                        keccak256(
                            abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, initCodeHash)
                        )
                    )
                )
            );
            if (uint160(hook) & mask == flags) return (hook, salt);
        }
        if (flags == LIVE_HOOK_FLAGS) revert LiveHookMiningFailed();
        revert HookMiningFailed();
    }

    function _deployHook(bytes32 salt, bytes memory initCode, address expected) internal {
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
        if (!ok || expected.code.length == 0) revert HookDeploymentFailed();
    }

    // ------------------------------------------------------------------ helpers

    function _requireCode(address account) internal view {
        if (account.code.length == 0) revert MissingContract(account);
    }

    function _expect(string memory name, address expected, address actual) internal pure {
        if (expected != actual) revert AddressMismatch(name, expected, actual);
    }

    function _write(Deployment memory d) internal {
        string memory k = "varada-base";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", d.deployBlock);
        vm.serializeAddress(k, "factory", d.factory);
        vm.serializeAddress(k, "hook", d.hook);
        vm.serializeAddress(k, "lpLocker", d.lpLocker);
        vm.serializeAddress(k, "feeVault", d.feeVault);
        vm.serializeAddress(k, "feeConsolidator", d.feeConsolidator);
        vm.serializeAddress(k, "quoteRegistry", d.quoteRegistry);
        vm.serializeAddress(k, "causeRegistry", d.causeRegistry);
        vm.serializeAddress(k, "causeCatalog", d.causeCatalog);
        vm.serializeAddress(k, "epochGovernor", d.epochGovernor);
        vm.serializeAddress(k, "donationDistributor", d.donationDistributor);
        vm.serializeAddress(k, "profileRegistry", d.profileRegistry);
        vm.serializeAddress(k, "resolver", d.resolver);
        vm.serializeAddress(k, "takeoverGovernor", d.takeoverGovernor);
        vm.serializeAddress(k, "votingScheme", d.votingScheme);
        vm.serializeAddress(k, "tallyVerifier", d.tallyVerifier);
        vm.serializeAddress(k, "ballotChain", d.ballotChain);
        vm.serializeAddress(k, "transcriptLib", d.transcriptLib);
        vm.serializeUint(k, "noirKeyId", d.noirKeyId);
        string memory json = vm.serializeAddress(k, "curatorRegistry", d.curatorRegistry);

        vm.createDir("deployments", true);
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), ".json"));
    }

    function _writeLive(LiveDeployment memory l) internal {
        string memory k = "varada-base-live";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "rotationGovernor", l.rotationGovernor);
        vm.serializeAddress(k, "liveVault", l.liveVault);
        string memory json = vm.serializeAddress(k, "liveHook", l.liveHook);
        vm.createDir("deployments", true);
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), "-live.json"));
    }

    /// @dev One JSON for tooling (`script/manifest-to-config.mjs`): same `addresses`,
    ///      `indexerEnv` and `webConfig` keys as `DeployV3Routes._writeManifest`, plus the Noir
    ///      stack. `8453-manifest.json` on a broadcast, `8453-manifest-dryrun.json` otherwise.
    function _writeManifest(
        Deployment memory d,
        LiveDeployment memory l,
        Config memory cfg,
        address deployer,
        bool broadcast
    ) internal {
        string memory a = "base-addresses";
        vm.serializeAddress(a, "factory", d.factory);
        vm.serializeAddress(a, "hook", d.hook);
        vm.serializeAddress(a, "lpLocker", d.lpLocker);
        vm.serializeAddress(a, "feeVault", d.feeVault);
        vm.serializeAddress(a, "feeConsolidator", d.feeConsolidator);
        vm.serializeAddress(
            a, "v3SwapExecutor", address(FeeConsolidatorV3(payable(d.feeConsolidator)).executor())
        );
        vm.serializeAddress(a, "quoteRegistry", d.quoteRegistry);
        vm.serializeAddress(a, "causeRegistry", d.causeRegistry);
        vm.serializeAddress(a, "causeCatalog", d.causeCatalog);
        vm.serializeAddress(a, "epochGovernor", d.epochGovernor);
        vm.serializeAddress(a, "donationDistributor", d.donationDistributor);
        vm.serializeAddress(a, "profileRegistry", d.profileRegistry);
        vm.serializeAddress(a, "resolver", d.resolver);
        vm.serializeAddress(a, "takeoverGovernor", d.takeoverGovernor);
        vm.serializeAddress(a, "votingScheme", d.votingScheme);
        vm.serializeAddress(a, "tallyVerifier", d.tallyVerifier);
        vm.serializeAddress(a, "ballotChain", d.ballotChain);
        vm.serializeAddress(a, "transcriptLib", d.transcriptLib);
        vm.serializeAddress(a, "curatorRegistry", d.curatorRegistry);
        vm.serializeAddress(a, "rotationGovernor", l.rotationGovernor);
        vm.serializeAddress(a, "liveVault", l.liveVault);
        string memory addrs = vm.serializeAddress(a, "liveHook", l.liveHook);

        string memory e = "base-indexerEnv";
        vm.serializeUint(e, "START_BLOCK", d.deployBlock);
        vm.serializeAddress(e, "FACTORY_ADDRESS", d.factory);
        vm.serializeAddress(e, "FEE_VAULT_ADDRESS", d.feeVault);
        vm.serializeAddress(e, "FEE_CONSOLIDATOR_ADDRESS", d.feeConsolidator);
        vm.serializeAddress(e, "QUOTE_REGISTRY_ADDRESS", d.quoteRegistry);
        vm.serializeAddress(e, "CAUSE_REGISTRY_ADDRESS", d.causeRegistry);
        vm.serializeAddress(e, "EPOCH_GOVERNOR_ADDRESS", d.epochGovernor);
        vm.serializeAddress(e, "DONATION_DISTRIBUTOR_ADDRESS", d.donationDistributor);
        vm.serializeAddress(e, "TOKEN_REGISTRY_ADDRESS", d.profileRegistry);
        vm.serializeAddress(e, "CAUSE_CATALOG_ADDRESS", d.causeCatalog);
        vm.serializeAddress(e, "CURATOR_REGISTRY_ADDRESS", d.curatorRegistry);
        vm.serializeAddress(e, "VOTING_SCHEME_ADDRESS", d.votingScheme);
        vm.serializeAddress(e, "TAKEOVER_GOVERNOR_ADDRESS", d.takeoverGovernor);
        string memory indexerEnv =
            vm.serializeAddress(e, "ROTATION_GOVERNOR_ADDRESS", l.rotationGovernor);

        string memory w = "base-webConfig";
        vm.serializeUint(w, "chainId", block.chainid);
        vm.serializeAddress(w, "factoryAddress", d.factory);
        vm.serializeUint(w, "factoryDeployBlock", d.deployBlock);
        vm.serializeAddress(w, "vaultAddress", d.feeVault);
        vm.serializeAddress(w, "governorAddress", d.epochGovernor);
        vm.serializeAddress(w, "profileRegistryAddress", d.profileRegistry);
        vm.serializeAddress(w, "votingSchemeAddress", d.votingScheme);
        vm.serializeAddress(w, "takeoverGovernorAddress", d.takeoverGovernor);
        string memory webConfig =
            vm.serializeAddress(w, "curatorRegistryAddress", d.curatorRegistry);

        string memory m = "base-manifest";
        vm.serializeUint(m, "chainId", block.chainid);
        vm.serializeBool(m, "broadcast", broadcast);
        vm.serializeUint(m, "deployBlock", d.deployBlock);
        vm.serializeAddress(m, "deployer", deployer);
        vm.serializeAddress(m, "owner", cfg.owner);
        vm.serializeAddress(m, "platformTreasury", cfg.platformTreasury);
        vm.serializeString(m, "gitCommit", vm.envOr("GIT_COMMIT", string("unset")));
        vm.serializeUint(m, "noirKeyId", d.noirKeyId);
        vm.serializeBytes32(m, "noirKeyCustody", cfg.noirKeyCustody);
        vm.serializeString(m, "ensParent", "varada.eth");
        vm.serializeString(
            m, "ensNextStep", "none on Base: ENS stays on Ethereum L1, no resolver is deployed"
        );
        vm.serializeString(m, "indexerEnv", indexerEnv);
        vm.serializeString(m, "webConfig", webConfig);
        string memory json = vm.serializeString(m, "addresses", addrs);

        string memory path = string.concat(
            "deployments/",
            vm.toString(block.chainid),
            broadcast ? "-manifest.json" : "-manifest-dryrun.json"
        );
        vm.createDir("deployments", true);
        vm.writeJson(json, path);
        console2.log("manifest written", path);
    }

    function _log(Deployment memory d, LiveDeployment memory l) internal pure {
        console2.log("factory", d.factory);
        console2.log("hook", d.hook);
        console2.log("lpLocker", d.lpLocker);
        console2.log("feeVault", d.feeVault);
        console2.log("feeConsolidator", d.feeConsolidator);
        console2.log("quoteRegistry", d.quoteRegistry);
        console2.log("causeRegistry", d.causeRegistry);
        console2.log("causeCatalog", d.causeCatalog);
        console2.log("epochGovernor", d.epochGovernor);
        console2.log("donationDistributor", d.donationDistributor);
        console2.log("profileRegistry", d.profileRegistry);
        console2.log("takeoverGovernor", d.takeoverGovernor);
        console2.log("votingScheme", d.votingScheme);
        console2.log("tallyVerifier", d.tallyVerifier);
        console2.log("ballotChain", d.ballotChain);
        console2.log("transcriptLib", d.transcriptLib);
        console2.log("noirKeyId", uint256(d.noirKeyId));
        console2.log("curatorRegistry", d.curatorRegistry);
        console2.log("rotationGovernor", l.rotationGovernor);
        console2.log("liveVault", l.liveVault);
        console2.log("liveHook", l.liveHook);
    }
}
