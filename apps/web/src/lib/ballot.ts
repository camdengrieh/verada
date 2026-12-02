/**
 * Encrypted ballots for `ZamaVotingScheme`. The voter's option index is encrypted in the browser
 * with `@zama-fhe/sdk` as an `euint8` input bound to `(scheme address, voter address)`, then sent
 * by the voter as `castBallot(governor, token, scope, encodeFheBallot(handle, inputProof))`.
 *
 * The SDK (and the TFHE WASM it embeds as base64) is loaded with a dynamic import on the first
 * ballot, so pages that never vote never download it.
 *
 * What leaves the browser while encrypting:
 *  - Host-chain reads the SDK needs (protocol and key versions): through the private RPC,
 *    public scope, like every other global read.
 *  - The relayer requests (key URL, input proof and its polling). Zama's mainnet relayer requires
 *    an API key a static site cannot hold, so on mainnet they go through the publisher's relayer
 *    proxy (`zamaRelayerUrl`, by default `<publisherUrl>/api/zama-relayer`), which adds the key and
 *    forwards no client IP. The relayer sees the scheme and voter addresses (both also public in
 *    the transaction moments later), never the choice.
 *  - The FHE public key and CRS (tens of MB), downloaded directly from the public object store the
 *    key URL lists.
 */
import { assertOption, encodeFheBallot } from "@varada/sdk";
import type { Address, EIP1193Provider, Hex, PublicClient } from "viem";

export interface EncryptChoiceParams {
  /** The voting scheme contract; the input proof is bound to it. */
  contractAddress: Address;
  /** The voter; the input proof is bound to them, so they must send the transaction. */
  userAddress: Address;
  /** Option index in `[0, MAX_BALLOT_OPTIONS)`. */
  choice: number;
}

export interface EncryptedChoice {
  handle: Hex;
  inputProof: Hex;
}

export interface Encryptor {
  encryptChoice(params: EncryptChoiceParams): Promise<EncryptedChoice>;
}

export interface ZamaEncryptorOptions {
  chainId: number;
  /** Public-scope client over the private RPC; backs the SDK's host-chain reads. */
  publicClient: PublicClient;
  relayerUrl?: string;
}

/** Varada runs on Ethereum mainnet only; the Zama mainnet preset is the one supported chain. */
export const ZAMA_CHAIN_IDS = [1, 11155111] as const;

/** Builds the ballot bytes for an encrypted choice. */
export function fheBallot({ handle, inputProof }: EncryptedChoice): Hex {
  return encodeFheBallot(handle, inputProof);
}

/** Encrypts `choice` and returns the ballot bytes to pass to `castBallot`. */
export async function buildFheBallot(encryptor: Encryptor, params: EncryptChoiceParams): Promise<Hex> {
  assertOption(params.choice);
  return fheBallot(await encryptor.encryptChoice(params));
}

/**
 * Creates an encryptor backed by `@zama-fhe/sdk`. Read-only SDK (no signer): encryption needs no
 * signature, only the voter's address. Nothing is persisted: storage is in memory and telemetry
 * headers are off.
 */
export async function createZamaEncryptor(opts: ZamaEncryptorOptions): Promise<Encryptor> {
  const [{ ZamaSDK, createConfig, memoryStorage }, { web }, { ViemProvider }, fheChains] = await Promise.all([
    import("@zama-fhe/sdk"),
    import("@zama-fhe/sdk/web"),
    import("@zama-fhe/sdk/viem"),
    import("@zama-fhe/sdk/chains"),
  ]);
  const preset = opts.chainId === 1 ? fheChains.mainnet : undefined;
  if (!preset) throw new Error(`Encrypted voting is not available on chain ${opts.chainId}`);

  // EIP-1193 view of the private public-scope client, so the SDK's reads never go direct.
  const network = { request: (args: unknown) => opts.publicClient.request(args as never) } as unknown as EIP1193Provider;
  const chain = { ...preset, network, relayerUrl: opts.relayerUrl ?? preset.relayerUrl };
  const config = createConfig({
    chains: [chain],
    provider: new ViemProvider({ publicClient: opts.publicClient }),
    storage: memoryStorage,
    telemetry: false,
    // Main-thread encryption: the static export cannot rely on a bundler-relocated worker URL.
    relayers: { [chain.id]: web({ offloadEncrypt: false, batchRpcCalls: true }) } as Record<typeof chain.id, ReturnType<typeof web>>,
  });
  const sdk = new ZamaSDK(config);

  return {
    async encryptChoice({ contractAddress, userAddress, choice }) {
      assertOption(choice);
      let encrypted: Awaited<ReturnType<typeof sdk.encrypt>>;
      try {
        encrypted = await sdk.encrypt({
          values: [{ type: "euint8", value: BigInt(choice) }],
          contractAddress,
          userAddress,
        });
      } catch (e) {
        const message = relayerErrorMessage(e);
        if (message) throw new Error(message, { cause: e });
        throw e;
      }
      const { encryptedValues, inputProof } = encrypted;
      const handle = encryptedValues[0];
      if (!handle) throw new Error("Zama SDK returned no encrypted value");
      return { handle, inputProof };
    },
  };
}

/** Texts of an error and its causes (the SDK wraps relayer failures). */
function errorTexts(e: unknown): string {
  const out: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (typeof cur === "string") {
      out.push(cur);
      break;
    }
    if (typeof cur !== "object") break;
    const o = cur as Record<string, unknown>;
    for (const k of ["name", "message", "shortMessage", "details", "responseMessage", "status", "label"]) {
      const v = o[k];
      if (typeof v === "string" || typeof v === "number") out.push(`${k}=${v}`);
    }
    const api = o.relayerApiError as Record<string, unknown> | undefined;
    if (api && typeof api === "object") out.push(`label=${String(api.label)}`, `message=${String(api.message)}`);
    cur = o.cause;
  }
  return out.join("\n");
}

/**
 * A readable message for a Zama relayer failure while encrypting, or undefined when the error is not
 * the relayer's. The SDK's own texts ("Fetch https://…/v2/keyurl failed!") say little to a voter.
 */
export function relayerErrorMessage(e: unknown): string | undefined {
  const t = errorTexts(e);
  if (!t) return undefined;
  const relayer = /relayer|keyurl|input-proof|user-decrypt|Fetch (?:GET|POST) failed|Fetch \S+ failed!/i.test(t);
  if (!relayer) return undefined;
  if (/relayer_not_configured|relayer proxy has no API key/i.test(t)) {
    return "Encrypted voting is unavailable right now: the site's Zama relayer proxy is not configured. Please try again later.";
  }
  if (/API Key|unauthori[sz]ed|status(?:=|: )40[13]\b/i.test(t)) {
    return "The Zama relayer refused to encrypt your ballot (it did not accept the site's API key). Please try again later.";
  }
  if (/rate_limited|protocol_overload|status(?:=|: )429\b/i.test(t)) {
    return "The Zama relayer is busy. Wait a few seconds and try again.";
  }
  if (/Fetch (?:GET|POST) failed|Fetch \S+ failed!|relayer_unreachable|status(?:=|: )5\d\d\b|timed? ?out/i.test(t)) {
    return "Could not reach the Zama relayer to encrypt your ballot. Check your connection and try again.";
  }
  return undefined;
}

/** One lazily created encryptor per (chain, relayer); a failed init is retried on the next call. */
export function lazyEncryptor(opts: () => ZamaEncryptorOptions): () => Promise<Encryptor> {
  let pending: Promise<Encryptor> | undefined;
  let key = "";
  return () => {
    const o = opts();
    const k = `${o.chainId}|${o.relayerUrl ?? ""}`;
    if (!pending || k !== key) {
      key = k;
      const p = createZamaEncryptor(o);
      pending = p;
      p.catch(() => {
        if (pending === p) pending = undefined;
      });
    }
    return pending;
  };
}
