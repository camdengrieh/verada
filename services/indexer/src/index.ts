import { ponder } from "ponder:registry";
import { onCauseAdded, onCauseDeactivated, onPayoutUpdated } from "./handlers/causes";
import {
  onConsolidationFailed,
  onFeesAttributed,
  onFeesCollected,
  onFeesConsolidated,
  onSettled,
} from "./handlers/fees";
import {
  onActiveSet,
  onAgentRegistered,
  onAgentURISet,
  onAgentWalletLinked,
  onCurationSet,
  onCurationVoided,
  onCurationsSubmitted,
  onDescriptionSet,
  onSignerSet,
  onVaultDonated,
  onVaultGiven,
} from "./handlers/agents";
import { onCatalogVersionSet, onFocusSet } from "./handlers/catalog";
import { onEntityDonationReceived } from "./handlers/endaoment";
import {
  onBallotPrepared,
  onBallotSizeCapSet,
  onBallotSizeSet,
  onCuratedPicksUsed,
  onCurationGraceSet,
  onCurationSkipRequested,
  onDonated,
  onEpochCloseFailed,
  onEpochClosed,
  onEpochFinalized,
  onEpochOpened,
  onEpochScheduleSet,
  onLaunchSnapshotDelaySet,
  onLaunchSnapshotSet,
  onNoVoteFallbackApplied,
  onOrgDeployed,
  onShortlistScheduled,
  onSettleGraceSet,
  onShortlistSet,
  onTallyGraceSet,
  onTallyTimeoutFallbackApplied,
  onVoteCast,
} from "./handlers/governance";
import {
  onQuoteAssetAdded,
  onQuoteAssetDeactivated,
  onQuoteAssetReactivated,
} from "./handlers/quote";
import {
  onControllerChanged,
  onEditorChanged,
  onLogoChanged,
  onSuppressionChanged,
  onTextChanged,
  onTokenRegistered,
} from "./handlers/registry";
import {
  onBallotCast,
  onBallotCiphertext,
  onNoirBallotCast,
  onOutcomeRequested,
  onOutcomeSubmitted,
  onPollOpened,
  onTallyBatchSubmitted,
  onTallyRequested,
  onTallySubmitted,
} from "./handlers/scheme";
import { endaomentOrgDonationsOf, votingSchemeKindOf } from "./env";
import {
  onTakeoverCanceled,
  onTakeoverClosed,
  onTakeoverExecuted,
  onTakeoverProposed,
  onTakeoverSuperseded,
  onTakeoverTallied,
  onTakeoverVoteCast,
} from "./handlers/takeover";
import { onTokenTransfer } from "./handlers/market";
import { onTokenCreated } from "./handlers/token";
import {
  onClaimsConverted,
  onCredited,
  onDonationDeferred,
  onFeeTaken,
  onHeldRetried,
  onLiveDonated,
  onLiveModeConfigured,
  onLivePoolRegistered,
  onLiveTokenConfigured,
  onLiveTokenRegistered,
  onPlatformWithdrawn,
  onSkimmed,
} from "./handlers/live";
import {
  onCauseScheduled,
  onPeriodChangeScheduled,
  onRotationBallotPrepared,
  onRotationCuratedPicksUsed,
  onRotationTokenRegistered,
  onRoundFinalized,
} from "./handlers/rotation";

ponder.on("Factory:TokenCreated", onTokenCreated);
ponder.on("FeeVault:FeesAttributed", onFeesAttributed);
ponder.on("FeeVault:FeesCollected", onFeesCollected);
ponder.on("FeeVault:Settled", onSettled);
ponder.on("FeeConsolidator:FeesConsolidated", onFeesConsolidated);
ponder.on("FeeConsolidator:ConsolidationFailed", onConsolidationFailed);
ponder.on("QuoteRegistry:QuoteAssetAdded", onQuoteAssetAdded);
ponder.on("QuoteRegistry:QuoteAssetDeactivated", onQuoteAssetDeactivated);
ponder.on("QuoteRegistry:QuoteAssetReactivated", onQuoteAssetReactivated);
ponder.on("CauseRegistry:CauseAdded", onCauseAdded);
ponder.on("CauseRegistry:CauseDeactivated", onCauseDeactivated);
ponder.on("CauseRegistry:PayoutUpdated", onPayoutUpdated);
ponder.on("EpochGovernor:VoteCast", onVoteCast);
ponder.on("EpochGovernor:EpochOpened", onEpochOpened);
ponder.on("EpochGovernor:EpochClosed", onEpochClosed);
ponder.on("EpochGovernor:EpochCloseFailed", onEpochCloseFailed);
ponder.on("EpochGovernor:NoVoteFallbackApplied", onNoVoteFallbackApplied);
ponder.on("EpochGovernor:TallyTimeoutFallbackApplied", onTallyTimeoutFallbackApplied);
ponder.on("EpochGovernor:EpochFinalized", onEpochFinalized);
ponder.on("EpochGovernor:ShortlistSet", onShortlistSet);
ponder.on("EpochGovernor:ShortlistScheduled", onShortlistScheduled);
ponder.on("EpochGovernor:CuratedPicksUsed", onCuratedPicksUsed);
ponder.on("EpochGovernor:CurationSkipRequested", onCurationSkipRequested);
ponder.on("EpochGovernor:BallotPrepared", onBallotPrepared);
ponder.on("EpochGovernor:BallotSizeCapSet", onBallotSizeCapSet);
ponder.on("EpochGovernor:BallotSizeSet", onBallotSizeSet);
ponder.on("EpochGovernor:LaunchSnapshotSet", onLaunchSnapshotSet);
ponder.on("EpochGovernor:EpochScheduleSet", onEpochScheduleSet);
ponder.on("EpochGovernor:TallyGraceSet", onTallyGraceSet);
ponder.on("EpochGovernor:LaunchSnapshotDelaySet", onLaunchSnapshotDelaySet);
ponder.on("EpochGovernor:CurationGraceSet", onCurationGraceSet);
ponder.on("FeeVault:SettleGraceSet", onSettleGraceSet);
ponder.on("CauseCatalog:CatalogVersionSet", onCatalogVersionSet);
ponder.on("TokenProfileRegistry:FocusSet", onFocusSet);
ponder.on("DonationDistributor:Donated", onDonated);
ponder.on("DonationDistributor:OrgDeployed", onOrgDeployed);
ponder.on("TokenProfileRegistry:TokenRegistered", onTokenRegistered);
ponder.on("TokenProfileRegistry:ControllerChanged", onControllerChanged);
ponder.on("TokenProfileRegistry:EditorChanged", onEditorChanged);
ponder.on("TokenProfileRegistry:TextChanged", onTextChanged);
ponder.on("TokenProfileRegistry:LogoChanged", onLogoChanged);
ponder.on("TokenProfileRegistry:SuppressionChanged", onSuppressionChanged);
// The chain's private-ballot scheme (from the deployment record, see src/env.ts). Ponder only
// fetches logs for registered events, so the other scheme entry in ponder.config.ts costs nothing.
if (votingSchemeKindOf(process.env) === "noir") {
  ponder.on("NoirVotingScheme:PollOpened", onPollOpened);
  ponder.on("NoirVotingScheme:BallotCast", onNoirBallotCast);
  ponder.on("NoirVotingScheme:BallotCiphertext", onBallotCiphertext);
  ponder.on("NoirVotingScheme:TallyRequested", onTallyRequested);
  ponder.on("NoirVotingScheme:TallyBatchSubmitted", onTallyBatchSubmitted);
  ponder.on("NoirVotingScheme:TallySubmitted", onTallySubmitted);
  ponder.on("NoirVotingScheme:OutcomeRequested", onOutcomeRequested);
  ponder.on("NoirVotingScheme:OutcomeSubmitted", onOutcomeSubmitted);
} else {
  ponder.on("ZamaVotingScheme:PollOpened", onPollOpened);
  ponder.on("ZamaVotingScheme:BallotCast", onBallotCast);
  ponder.on("ZamaVotingScheme:TallyRequested", onTallyRequested);
  ponder.on("ZamaVotingScheme:TallySubmitted", onTallySubmitted);
  ponder.on("ZamaVotingScheme:OutcomeRequested", onOutcomeRequested);
  ponder.on("ZamaVotingScheme:OutcomeSubmitted", onOutcomeSubmitted);
}
ponder.on("TakeoverGovernor:TakeoverProposed", onTakeoverProposed);
ponder.on("TakeoverGovernor:TakeoverVoteCast", onTakeoverVoteCast);
ponder.on("TakeoverGovernor:TakeoverClosed", onTakeoverClosed);
ponder.on("TakeoverGovernor:TakeoverTallied", onTakeoverTallied);
ponder.on("TakeoverGovernor:TakeoverExecuted", onTakeoverExecuted);
ponder.on("TakeoverGovernor:TakeoverCanceled", onTakeoverCanceled);
ponder.on("TakeoverGovernor:TakeoverSuperseded", onTakeoverSuperseded);
ponder.on("CuratorRegistry:AgentRegistered", onAgentRegistered);
ponder.on("CuratorRegistry:SignerSet", onSignerSet);
ponder.on("CuratorRegistry:ActiveSet", onActiveSet);
ponder.on("CuratorRegistry:DescriptionSet", onDescriptionSet);
ponder.on("CuratorRegistry:AgentURISet", onAgentURISet);
ponder.on("CuratorRegistry:AgentWalletLinked", onAgentWalletLinked);
ponder.on("CuratorRegistry:CurationSet", onCurationSet);
ponder.on("CuratorRegistry:CurationVoided", onCurationVoided);
ponder.on("CuratorRegistry:CurationsSubmitted", onCurationsSubmitted);
ponder.on("AgentVault:Donated", onVaultDonated);
ponder.on("AgentVault:Given", onVaultGiven);

// Direct Endaoment org donations (donor leaderboards). This source has no address filter, which
// some RPC providers refuse: ENDAOMENT_ORG_DONATIONS=off leaves it out.
if (endaomentOrgDonationsOf(process.env)) ponder.on("EndaomentOrg:EntityDonationReceived", onEntityDonationReceived);

// Live-donation mode.
ponder.on("Factory:LiveModeConfigured", onLiveModeConfigured);
ponder.on("FeeConsolidator:ClaimsConverted", onClaimsConverted);
ponder.on("VaradaLiveHook:TokenConfigured", onLiveTokenConfigured);
ponder.on("VaradaLiveHook:PoolRegistered", onLivePoolRegistered);
ponder.on("VaradaLiveHook:FeeTaken", onFeeTaken);
ponder.on("VaradaLiveHook:HeldRetried", onHeldRetried);
ponder.on("LiveDonationVault:LiveTokenRegistered", onLiveTokenRegistered);
ponder.on("LiveDonationVault:Credited", onCredited);
ponder.on("LiveDonationVault:Donated", onLiveDonated);
ponder.on("LiveDonationVault:DonationDeferred", onDonationDeferred);
ponder.on("LiveDonationVault:PlatformWithdrawn", onPlatformWithdrawn);
ponder.on("LiveDonationVault:Skimmed", onSkimmed);
// RotationGovernor: designated-cause and period changes, and frozen ballots (see handlers/rotation.ts).
ponder.on("RotationGovernor:TokenRegistered", onRotationTokenRegistered);
ponder.on("RotationGovernor:CauseScheduled", onCauseScheduled);
ponder.on("RotationGovernor:RoundFinalized", onRoundFinalized);
ponder.on("RotationGovernor:PeriodChangeScheduled", onPeriodChangeScheduled);
ponder.on("RotationGovernor:CuratedPicksUsed", onRotationCuratedPicksUsed);
ponder.on("RotationGovernor:BallotPrepared", onRotationBallotPrepared);
// Market data: holder balances from every transfer; trades from PoolManager transfers' receipts.
ponder.on("VaradaToken:Transfer", onTokenTransfer);
