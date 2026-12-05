import { decodeFunctionData, encodeAbiParameters } from "viem";
import { describe, expect, it } from "vitest";
import { longZero } from "../../src/treasury/mirror.js";
import {
  addLiquidityCalldata, hbarForUsdc, LP_ADD_GAS, LP_REMOVE_GAS_LIMIT, pairHbarUsd, readLpPosition, readPair, removeLiquidityCalldata, ROUTER_V1_ABI, SAUCER_V1,
} from "../../src/treasury/saucerswap-v1.js";

const word = (n: bigint | number | string) => encodeAbiParameters([{ type: "uint256" }], [BigInt(n)]).slice(2);
const addr = (id: string) => `0x${longZero(id).slice(2).padStart(64, "0")}`;

function fake(env: "testnet" | "mainnet", token0: string, reserves: [bigint, bigint], opts: { lpToken?: string; supply?: string | null; accountTokens?: any[] } = {}) {
  const cfg = SAUCER_V1[env];
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (u.endsWith("/api/v1/contracts/call")) {
      const data = JSON.parse(String(init!.body)).data as string;
      if (data.startsWith("0x0902f1ac")) return json({ result: `0x${word(reserves[0])}${word(reserves[1])}${word(1)}` });
      if (data.startsWith("0x0dfe1681")) return json({ result: addr(token0) });
      if (data.startsWith("0x5fcbd285")) return json({ result: addr(opts.lpToken ?? cfg.lpToken) });
    }
    if (u.includes(`/api/v1/tokens/${cfg.lpToken}`)) return json(opts.supply === null ? {} : { total_supply: opts.supply ?? "1000000000" });
    if (u.includes("/api/v1/accounts/") && u.includes("/tokens")) return json({ tokens: opts.accountTokens ?? [] });
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl };
}

describe("saucerswap v1 pair", () => {
  it("pins the verified ids", () => {
    expect(SAUCER_V1.mainnet).toMatchObject({ router: "0.0.3045981", usdc: "0.0.456858", whbar: "0.0.1456986", pair: "0.0.1462797", lpToken: "0.0.1462798" });
    expect(SAUCER_V1.testnet).toMatchObject({ router: "0.0.19264", usdc: "0.0.429274", whbar: "0.0.15058", pair: "0.0.11735415", lpToken: "0.0.11735416" });
  });

  it("maps testnet reserves by token0 = WHBAR", async () => {
    const p = await readPair("testnet", fake("testnet", SAUCER_V1.testnet.whbar, [3508072806n, 1509780n], { supply: "72599697" }));
    expect(p).toEqual({ usdcAtomic: 1509780n, tinybar: 3508072806n, lpSupply: 72599697n });
  });

  it("maps mainnet reserves by token0 = USDC", async () => {
    const p = await readPair("mainnet", fake("mainnet", SAUCER_V1.mainnet.usdc, [183982185119n, 408847765072841n], { supply: "5678986103025" }));
    expect(p.usdcAtomic).toBe(183982185119n);
    expect(p.tinybar).toBe(408847765072841n);
    expect(pairHbarUsd(p)).toBeCloseTo(0.045, 3);
    expect(hbarForUsdc(1_000_000n, p)).toBeGreaterThan(2_222_000_000n);
    expect(hbarForUsdc(1_000_000n, p)).toBeLessThan(2_222_400_000n);
  });

  it("throws when the LP token read has no total supply", async () => {
    await expect(readPair("mainnet", fake("mainnet", SAUCER_V1.mainnet.usdc, [1n, 1n], { supply: null }))).rejects.toThrow(/total supply/);
  });

  it("throws on unknown token0 and on an unpinned lpToken", async () => {
    await expect(readPair("mainnet", fake("mainnet", "0.0.1234", [1n, 1n]))).rejects.toThrow(/token0/);
    await expect(readPair("mainnet", fake("mainnet", SAUCER_V1.mainnet.usdc, [1n, 1n], { lpToken: "0.0.99" }))).rejects.toThrow(/lpToken/);
  });

  it("reads the LP position pro rata and the association", async () => {
    const f = fake("testnet", SAUCER_V1.testnet.whbar, [3508072806n, 1509780n], { supply: "72599697", accountTokens: [{ token_id: SAUCER_V1.testnet.lpToken, balance: 7259969 }] });
    const pos = await readLpPosition("testnet", "0.0.1", f);
    expect(pos.associated).toBe(true);
    expect(pos.lpAtomic).toBe(7259969n);
    expect(pos.usdcAtomic).toBe((7259969n * 1509780n) / 72599697n);
    expect(pos.tinybar).toBe((7259969n * 3508072806n) / 72599697n);
    const none = await readLpPosition("testnet", "0.0.1", fake("testnet", SAUCER_V1.testnet.whbar, [3508072806n, 1509780n], { supply: "72599697" }));
    expect(none).toEqual({ lpAtomic: 0n, usdcAtomic: 0n, tinybar: 0n, associated: false });
  });
});

describe("saucerswap v1 calldata", () => {
  const to = "0x3b537fe24a2dd3312face1357083c02e966bfe6c" as const;
  it("addLiquidityETH with 99% mins", () => {
    const data = addLiquidityCalldata("mainnet", { usdcAtomic: 1_000_000n, tinybar: 2_222_222_222n, slippage: 0.01, to, deadline: 9n });
    const d = decodeFunctionData({ abi: ROUTER_V1_ABI, data });
    expect(d.functionName).toBe("addLiquidityETH");
    expect((d.args as readonly unknown[]).map((x) => (typeof x === "string" ? x.toLowerCase() : x))).toEqual([longZero(SAUCER_V1.mainnet.usdc), 1_000_000n, 990_000n, 2_199_999_999n, to, 9n]);
  });
  it("removeLiquidityETH with the given mins", () => {
    const data = removeLiquidityCalldata("testnet", { lpAtomic: 5n, minUsdc: 1n, minTinybar: 2n, to, deadline: 9n });
    const d = decodeFunctionData({ abi: ROUTER_V1_ABI, data });
    expect(d.functionName).toBe("removeLiquidityETH");
    expect((d.args as readonly unknown[]).map((x) => (typeof x === "string" ? x.toLowerCase() : x))).toEqual([longZero(SAUCER_V1.testnet.usdc), 5n, 1n, 2n, to, 9n]);
  });
  it("gas constants", () => {
    expect(LP_ADD_GAS).toBe(240_000);
    expect(LP_REMOVE_GAS_LIMIT).toBe(3_100_000);
  });
});
