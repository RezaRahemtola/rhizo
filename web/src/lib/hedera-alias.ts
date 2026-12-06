const ENTITY_ID = /^0\.0\.\d+$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Whether the mirror node maps Hedera `account` to `evm` (the EVM alias the enclave's report binds).
 * False on malformed input or a mismatch; rejects when the mirror node does not answer.
 */
export async function isAliasOf(mirrorBase: string, account: string, evm: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  if (!ENTITY_ID.test(account) || !EVM_ADDRESS.test(evm)) return false;
  const res = await fetchFn(`${mirrorBase}/api/v1/accounts/${account}?transactions=false`);
  if (!res.ok) throw new Error(`mirror node answered ${res.status}`);
  const body = (await res.json()) as { account?: unknown; evm_address?: unknown };
  return body.account === account && typeof body.evm_address === "string" && body.evm_address.toLowerCase() === evm.toLowerCase();
}
