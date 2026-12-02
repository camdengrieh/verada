import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

const encrypt = vi.fn();

vi.mock("@zama-fhe/sdk", () => ({
  ZamaSDK: class {
    encrypt = encrypt;
  },
  createConfig: (p: unknown) => p,
  memoryStorage: { kind: "memory" },
}));
vi.mock("@zama-fhe/sdk/web", () => ({ web: (o: unknown) => ({ type: "web", options: o }) }));
vi.mock("@zama-fhe/sdk/viem", () => ({ ViemProvider: class {} }));
vi.mock("@zama-fhe/sdk/chains", () => ({ mainnet: { id: 1, relayerUrl: "https://relayer.mainnet.zama.org" } }));

const { createZamaEncryptor, relayerErrorMessage } = await import("@/lib/ballot");
const { mergeRuntimeConfig, envDefaults, zamaRelayerUrlFor } = await import("@/lib/config");

const client = { request: vi.fn() } as unknown as PublicClient;
const params = {
  contractAddress: "0x00000000000000000000000000000000000000c1",
  userAddress: "0x00000000000000000000000000000000000000a1",
  choice: 1,
} as const;

/** The SDK's relayer failures: an outer error whose cause carries the relayer text. */
const wrapped = (message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error("Encryption failed", { cause: Object.assign(new Error(message), extra) }), { name: "EncryptionFailedError" });

describe("zamaRelayerUrlFor", () => {
  it("defaults to the publisher's relayer proxy on mainnet", () => {
    expect(zamaRelayerUrlFor({ chainId: 1, publisherUrl: "https://pub.example/" })).toBe("https://pub.example/api/zama-relayer");
  });

  it("prefers an explicit zamaRelayerUrl and drops a trailing /v2 (the SDK appends it)", () => {
    expect(zamaRelayerUrlFor({ chainId: 1, publisherUrl: "https://pub.example", zamaRelayerUrl: "https://proxy.example/api/zama-relayer/v2/" })).toBe(
      "https://proxy.example/api/zama-relayer",
    );
    expect(zamaRelayerUrlFor({ chainId: 1, zamaRelayerUrl: "https://relayer.example" })).toBe("https://relayer.example");
  });

  it("leaves the SDK preset without a publisher, or off mainnet", () => {
    expect(zamaRelayerUrlFor({ chainId: 1 })).toBeUndefined();
    expect(zamaRelayerUrlFor({ chainId: 31337, publisherUrl: "http://localhost:42070" })).toBeUndefined();
  });

  it("reads zamaRelayerUrl from config.json", () => {
    const c = mergeRuntimeConfig(envDefaults(), { chainId: 1, publisherUrl: "https://pub.example", zamaRelayerUrl: "https://other.example/zr" });
    expect(zamaRelayerUrlFor(c)).toBe("https://other.example/zr");
    expect(zamaRelayerUrlFor(mergeRuntimeConfig(envDefaults(), { chainId: 1, publisherUrl: "https://pub.example" }))).toBe(
      "https://pub.example/api/zama-relayer",
    );
  });
});

describe("relayer errors while encrypting", () => {
  it("names an unreachable relayer instead of 'Fetch ... failed!'", () => {
    expect(relayerErrorMessage(wrapped("Fetch https://relayer.mainnet.zama.org/v2/keyurl failed!"))).toMatch(/Could not reach the Zama relayer/);
    expect(relayerErrorMessage(new Error("Fetch POST failed."))).toMatch(/Could not reach/);
  });

  it("explains a rejected API key", () => {
    expect(
      relayerErrorMessage(wrapped("HTTP error! status: 403 on https://relayer.mainnet.zama.org/v2/keyurl: Unauthorized. Missing or invalid Zama API Key")),
    ).toMatch(/refused/);
    expect(relayerErrorMessage({ name: "RelayerResponseStatusError", message: "INPUT_PROOF: Relayer returned unexpected response status: 401", status: 401 })).toMatch(/refused/);
  });

  it("explains the proxy's 503 and 429", () => {
    expect(
      relayerErrorMessage(
        wrapped("HTTP error! status: 503 on https://pub.example/api/zama-relayer/v2/keyurl: The Zama relayer proxy has no API key configured; encrypted voting is unavailable on this server"),
      ),
    ).toMatch(/relayer proxy is not configured/);
    expect(relayerErrorMessage({ message: "Relayer throttled", relayerApiError: { label: "rate_limited", message: "slow down" } })).toMatch(/busy/);
  });

  it("leaves unrelated errors alone", () => {
    expect(relayerErrorMessage(new Error("execution reverted"))).toBeUndefined();
    expect(relayerErrorMessage(undefined)).toBeUndefined();
  });

  it("encryptChoice rethrows relayer failures with the readable message and the original as cause", async () => {
    const original = wrapped("Fetch https://relayer.mainnet.zama.org/v2/keyurl failed!");
    encrypt.mockRejectedValueOnce(original);
    const enc = await createZamaEncryptor({ chainId: 1, publicClient: client });
    const err = (await enc.encryptChoice(params).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/Could not reach the Zama relayer/);
    expect(err.cause).toBe(original);

    const other = new Error("boom");
    encrypt.mockRejectedValueOnce(other);
    await expect(enc.encryptChoice(params)).rejects.toBe(other);
  });
});
