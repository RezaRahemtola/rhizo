import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/** Public identity of the enclave-born key. Never holds the private key. */
export type TeeIdentity = { evmAddress: `0x${string}`; publicKeyHex: string; bootedAt: string };

export function createIdentity(): { identity: TeeIdentity; privateKey: `0x${string}` } {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  return {
    identity: { evmAddress: account.address, publicKeyHex: account.publicKey, bootedAt: new Date().toISOString() },
    privateKey,
  };
}
