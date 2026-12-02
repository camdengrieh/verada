import { createConfig, factory } from "ponder";
import { getAbiItem } from "viem";
import {
  AgentVaultAbi,
  CauseCatalogAbi,
  CuratorRegistryAbi,
  CauseRegistryAbi,
  DonationDistributorAbi,
  EndaomentEntityAbi,
  EpochGovernorAbi,
  FeeConsolidatorAbi,
  FeeVaultAbi,
  LiveDonationVaultAbi,
  QuoteRegistryAbi,
  RotationGovernorAbi,
  NoirVotingSchemeAbi,
  TakeoverGovernorAbi,
  TokenProfileRegistryAbi,
  VaradaFactoryAbi,
  VaradaLiveHookAbi,
  ZamaVotingSchemeAbi,
  VaradaTokenAbi,
} from "./src/abis";
import { readEnv } from "./src/env";

// One production chain per process: `CHAIN_ID` (1 Ethereum, 8453 Base), its RPC from
// `PONDER_RPC_URL_<id>`, its contracts from the bundled deployment record or the `*_ADDRESS`
// variables (see src/env.ts). The chain key is `mainnet` on Ethereum and `base` on Base (it names
// the chain in `/status`); nothing else depends on it.
const env = readEnv(process.env);
const chain: string = env.chainName;

export default createConfig({
  chains: {
    [chain]: {
      id: env.chainId,
      rpc: env.rpcUrls.length === 1 ? env.rpcUrls[0] : env.rpcUrls,
      ...(env.ethGetLogsBlockRange ? { ethGetLogsBlockRange: env.ethGetLogsBlockRange } : {}),
      ...(env.pollingInterval ? { pollingInterval: env.pollingInterval } : {}),
    },
  },
  contracts: {
    Factory: {
      abi: VaradaFactoryAbi,
      chain,
      address: env.factory,
      startBlock: env.startBlock,
    },
    // Every Varada token (child of the factory's `TokenCreated`): all transfers, for holder balances,
    // and trades from the receipts of transfers into or out of the PoolManager. (Ponder keeps one
    // filter per event selector, so a `from: PoolManager` + `to: PoolManager` filter pair on one
    // source silently dropped the `from` side: every buy went unindexed.)
    VaradaToken: {
      abi: VaradaTokenAbi,
      chain,
      address: factory({
        address: env.factory,
        event: getAbiItem({ abi: VaradaFactoryAbi, name: "TokenCreated" }),
        parameter: "token",
      }),
      startBlock: env.startBlock,
    },
    FeeVault: {
      abi: FeeVaultAbi,
      chain,
      address: env.feeVault,
      startBlock: env.startBlock,
    },
    FeeConsolidator: {
      abi: FeeConsolidatorAbi,
      chain,
      address: env.feeConsolidator,
      startBlock: env.startBlock,
    },
    QuoteRegistry: {
      abi: QuoteRegistryAbi,
      chain,
      address: env.quoteRegistry,
      startBlock: env.startBlock,
    },
    CauseRegistry: {
      abi: CauseRegistryAbi,
      chain,
      address: env.causeRegistry,
      startBlock: env.startBlock,
    },
    CuratorRegistry: {
      abi: CuratorRegistryAbi,
      chain,
      address: env.curatorRegistry,
      startBlock: env.startBlock,
    },
    // One vault per curator agent, created by `registerAgent`.
    AgentVault: {
      abi: AgentVaultAbi,
      chain,
      address: factory({
        address: env.curatorRegistry,
        event: getAbiItem({ abi: CuratorRegistryAbi, name: "AgentRegistered" }),
        parameter: "vault",
      }),
      startBlock: env.startBlock,
    },
    CauseCatalog: {
      abi: CauseCatalogAbi,
      chain,
      address: env.causeCatalog,
      startBlock: env.startBlock,
    },
    EpochGovernor: {
      abi: EpochGovernorAbi,
      chain,
      address: env.epochGovernor,
      startBlock: env.startBlock,
    },
    DonationDistributor: {
      abi: DonationDistributorAbi,
      chain,
      address: env.donationDistributor,
      startBlock: env.startBlock,
    },
    TokenProfileRegistry: {
      abi: TokenProfileRegistryAbi,
      chain,
      address: env.tokenRegistry,
      startBlock: env.startBlock,
    },
    // Ballots for both governors go through the scheme. Both entries name the same address; only
    // the one of the chain's scheme kind gets handlers (src/index.ts), so only it is fetched.
    ZamaVotingScheme: {
      abi: ZamaVotingSchemeAbi,
      chain,
      address: env.votingScheme,
      startBlock: env.startBlock,
    },
    NoirVotingScheme: {
      abi: NoirVotingSchemeAbi,
      chain,
      address: env.votingScheme,
      startBlock: env.startBlock,
    },
    TakeoverGovernor: {
      abi: TakeoverGovernorAbi,
      chain,
      address: env.takeoverGovernor,
      startBlock: env.startBlock,
    },
    // Live-donation mode: the hook and vault are found through the factory's one-time
    // `LiveModeConfigured`, so nothing is indexed for them until live mode is enabled.
    VaradaLiveHook: {
      abi: VaradaLiveHookAbi,
      chain,
      address: factory({
        address: env.factory,
        event: getAbiItem({ abi: VaradaFactoryAbi, name: "LiveModeConfigured" }),
        parameter: "liveHook",
      }),
      startBlock: env.startBlock,
    },
    LiveDonationVault: {
      abi: LiveDonationVaultAbi,
      chain,
      address: factory({
        address: env.factory,
        event: getAbiItem({ abi: VaradaFactoryAbi, name: "LiveModeConfigured" }),
        parameter: "liveVault",
      }),
      startBlock: env.startBlock,
    },
    // Direct donations to Endaoment orgs from any address, for the per-cause donor leaderboards.
    // No address filter: the handler keeps only logs whose emitter is a real Endaoment org (its
    // `orgId()` maps back to it through the OrgFundFactory), so a look-alike event is ignored.
    EndaomentOrg: {
      abi: EndaomentEntityAbi,
      chain,
      startBlock: env.endaomentStartBlock,
    },
    // Optional (ROTATION_GOVERNOR_ADDRESS); the zero address indexes nothing.
    RotationGovernor: {
      abi: RotationGovernorAbi,
      chain,
      address: env.rotationGovernor,
      startBlock: env.startBlock,
    },
  },
});
