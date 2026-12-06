import { describe, expect, it } from "vitest";
import { isAliasOf } from "../../web/src/lib/hedera-alias.js";

const EVM = "0x" + "ab".repeat(20);
const MIRROR = "https://mainnet.mirrornode.hedera.com";

const mirror = (body: unknown, status = 200) => {
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchFn, urls };
};

describe("isAliasOf", () => {
  it("is true only when the mirror node maps the account to the bound EVM address", async () => {
    const ok = mirror({ account: "0.0.900", evm_address: EVM.toUpperCase().replace("0X", "0x") });
    expect(await isAliasOf(MIRROR, "0.0.900", EVM, ok.fetchFn)).toBe(true);
    expect(ok.urls).toEqual([`${MIRROR}/api/v1/accounts/0.0.900?transactions=false`]);
    expect(await isAliasOf(MIRROR, "0.0.900", EVM, mirror({ account: "0.0.900", evm_address: "0x" + "cd".repeat(20) }).fetchFn)).toBe(false);
    expect(await isAliasOf(MIRROR, "0.0.901", EVM, mirror({ account: "0.0.900", evm_address: EVM }).fetchFn)).toBe(false);
    expect(await isAliasOf(MIRROR, "0.0.900", EVM, mirror({}).fetchFn)).toBe(false);
  });

  it("rejects malformed input and mirror errors", async () => {
    await expect(isAliasOf(MIRROR, "0.0.900", EVM, mirror({}, 404).fetchFn)).rejects.toThrow(/404/);
    expect(await isAliasOf(MIRROR, "0.0.900/../x", EVM, mirror({ account: "0.0.900", evm_address: EVM }).fetchFn)).toBe(false);
    expect(await isAliasOf(MIRROR, "0.0.900", "0x12", mirror({ account: "0.0.900", evm_address: "0x12" }).fetchFn)).toBe(false);
  });
});
